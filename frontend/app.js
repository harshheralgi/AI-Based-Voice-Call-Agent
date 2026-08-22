/* =====================================================================
   VAI Voice AI Assistant — app.js
   Handles: call lifecycle, mic capture (MediaRecorder), sending audio to
   the backend, queued playback of agent audio, live transcript, timer,
   and the two data-inspection tables (orders / feedback).
   ===================================================================== */

// ---- Configuration -----------------------------------------------------
// Point this at your running FastAPI backend.
const API_BASE_URL = window.NOVASTORE_API_BASE || "http://localhost:8000";

// Silence detection tuning for auto-stop-on-pause recording.
const SILENCE_THRESHOLD = 0.015;   // RMS amplitude below which audio counts as "silence"
const SILENCE_HOLD_MS = 1400;      // how long silence must persist before we stop recording
const MIN_RECORDING_MS = 600;      // ignore silence-stop before this much audio is captured

// ---- DOM references -----------------------------------------------------
const el = {
  statusBadge: document.getElementById("statusBadge"),
  statusLabel: document.getElementById("statusLabel"),
  timer: document.getElementById("timer"),
  callCaption: document.getElementById("callCaption"),
  orb: document.getElementById("orb"),
  callBtn: document.getElementById("callBtn"),
  callBtnLabel: document.getElementById("callBtnLabel"),
  transcript: document.getElementById("transcript"),
  transcriptEmpty: document.getElementById("transcriptEmpty"),
  agentAudio: document.getElementById("agentAudio"),
  ordersBody: document.getElementById("ordersBody"),
  feedbackBody: document.getElementById("feedbackBody"),
  refreshOrders: document.getElementById("refreshOrders"),
  refreshFeedback: document.getElementById("refreshFeedback"),
};

// ---- Call state -----------------------------------------------------
const state = {
  sessionId: null,
  inCall: false,
  timerInterval: null,
  elapsedSeconds: 0,
  mediaStream: null,
  mediaRecorder: null,
  recordedChunks: [],
  audioContext: null,
  analyser: null,
  silenceTimer: null,
  recordingStartedAt: 0,
  awaitingAgent: false,
};

// =====================================================================
// UI helpers
// =====================================================================
function setStatus(mode) {
  // mode: "ready" | "in-call" | "processing"
  el.statusBadge.dataset.state = mode;
  const labels = { ready: "Ready", "in-call": "In Call", processing: "Processing" };
  el.statusLabel.textContent = labels[mode] || mode;
}

function setOrb(mode) {
  // mode: "idle" | "listening" | "processing" | "speaking"
  el.orb.dataset.state = mode;
}

function setCaption(text) {
  el.callCaption.textContent = text;
}

function formatTime(totalSeconds) {
  const m = String(Math.floor(totalSeconds / 60)).padStart(2, "0");
  const s = String(totalSeconds % 60).padStart(2, "0");
  return `${m}:${s}`;
}

function startTimer() {
  state.elapsedSeconds = 0;
  el.timer.textContent = "00:00";
  state.timerInterval = setInterval(() => {
    state.elapsedSeconds += 1;
    el.timer.textContent = formatTime(state.elapsedSeconds);
  }, 1000);
}

function stopTimer() {
  clearInterval(state.timerInterval);
  state.timerInterval = null;
}

function addBubble(role, text) {
  el.transcriptEmpty.style.display = "none";
  const bubble = document.createElement("div");
  bubble.className = `bubble ${role}`;
  const tag = document.createElement("span");
  tag.className = "bubble-tag";
  tag.textContent = role === "agent" ? "VAI" : "You";
  bubble.appendChild(tag);
  bubble.appendChild(document.createTextNode(text));
  el.transcript.appendChild(bubble);
  el.transcript.scrollTop = el.transcript.scrollHeight;
}

function resetTranscript() {
  el.transcript.querySelectorAll(".bubble").forEach((b) => b.remove());
  el.transcriptEmpty.style.display = "block";
}

// =====================================================================
// Call lifecycle
// =====================================================================
el.callBtn.addEventListener("click", () => {
  if (state.inCall) {
    endCall("manual");
  } else {
    startCall();
  }
});

async function startCall() {
  el.callBtn.disabled = true;
  setCaption("Connecting…");

  try {
    state.mediaStream = await navigator.mediaDevices.getUserMedia({ audio: true });
  } catch (err) {
    setCaption("Microphone access is required to start a call.");
    el.callBtn.disabled = false;
    return;
  }

  resetTranscript();
  state.inCall = true;
  el.callBtn.dataset.state = "end";
  el.callBtnLabel.textContent = "End Call";
  el.callBtn.disabled = false;
  setStatus("in-call");
  setOrb("processing");
  setCaption("Connecting you with VAI…");
  startTimer();

  try {
    const res = await fetch(`${API_BASE_URL}/api/call/start`, { method: "POST" });
    if (!res.ok) throw new Error(`start_call failed: ${res.status}`);
    const data = await res.json();

    state.sessionId = data.session_id;
    addBubble("agent", data.text);
    setCaption("VAI is speaking…");
    setOrb("speaking");

    await playAgentAudio(data.audio_base64);

    if (data.is_hangup) {
      endCall("agent");
      return;
    }

    beginListening();
  } catch (err) {
    console.error(err);
    setCaption("Could not connect to the voice agent backend.");
    endCall("error");
  }
}

function endCall(reason) {
  state.inCall = false;
  stopTimer();
  stopRecordingCleanup();

  if (state.mediaStream) {
    state.mediaStream.getTracks().forEach((t) => t.stop());
    state.mediaStream = null;
  }

  el.callBtn.dataset.state = "start";
  el.callBtnLabel.textContent = "Start Call";
  el.callBtn.disabled = false;
  setStatus("ready");
  setOrb("idle");

  const captions = {
    manual: "Call ended. Press start to call again.",
    agent: "Call ended — thanks for calling VAI.",
    error: "Call ended due to a connection error.",
  };
  setCaption(captions[reason] || "Call ended.");

  state.sessionId = null;

  // Refresh the feedback log — the call likely just wrote a new row.
  loadFeedback();
}

// =====================================================================
// Recording: capture mic audio, auto-stop after a pause in speech
// =====================================================================
function beginListening() {
  if (!state.inCall) return;
  setStatus("in-call");
  setOrb("listening");
  setCaption("Listening… speak now.");

  state.recordedChunks = [];
  const mimeType = MediaRecorder.isTypeSupported("audio/webm;codecs=opus")
    ? "audio/webm;codecs=opus"
    : "audio/webm";

  state.mediaRecorder = new MediaRecorder(state.mediaStream, { mimeType });
  state.recordingStartedAt = Date.now();

  state.mediaRecorder.ondataavailable = (e) => {
    if (e.data && e.data.size > 0) state.recordedChunks.push(e.data);
  };

  state.mediaRecorder.onstop = handleRecordingStopped;

  state.mediaRecorder.start();
  setupSilenceDetection();
}

function setupSilenceDetection() {
  const AudioCtx = window.AudioContext || window.webkitAudioContext;
  state.audioContext = new AudioCtx();
  const source = state.audioContext.createMediaStreamSource(state.mediaStream);
  state.analyser = state.audioContext.createAnalyser();
  state.analyser.fftSize = 2048;
  source.connect(state.analyser);

  const buffer = new Float32Array(state.analyser.fftSize);
  let silenceStartedAt = null;

  function checkLevel() {
    if (!state.mediaRecorder || state.mediaRecorder.state !== "recording") return;

    state.analyser.getFloatTimeDomainData(buffer);
    let sumSquares = 0;
    for (let i = 0; i < buffer.length; i++) sumSquares += buffer[i] * buffer[i];
    const rms = Math.sqrt(sumSquares / buffer.length);

    const elapsedSinceStart = Date.now() - state.recordingStartedAt;

    if (rms < SILENCE_THRESHOLD) {
      if (silenceStartedAt === null) silenceStartedAt = Date.now();
      const silentFor = Date.now() - silenceStartedAt;
      if (silentFor >= SILENCE_HOLD_MS && elapsedSinceStart >= MIN_RECORDING_MS) {
        stopRecordingAndSend();
        return;
      }
    } else {
      silenceStartedAt = null;
    }

    state.silenceTimer = requestAnimationFrame(checkLevel);
  }

  state.silenceTimer = requestAnimationFrame(checkLevel);
}

function stopRecordingCleanup() {
  if (state.silenceTimer) {
    cancelAnimationFrame(state.silenceTimer);
    state.silenceTimer = null;
  }
  if (state.audioContext) {
    state.audioContext.close().catch(() => {});
    state.audioContext = null;
  }
  if (state.mediaRecorder && state.mediaRecorder.state === "recording") {
    state.mediaRecorder.onstop = null; // prevent double-handling on manual stop
    state.mediaRecorder.stop();
  }
  state.mediaRecorder = null;
}

function stopRecordingAndSend() {
  if (state.silenceTimer) {
    cancelAnimationFrame(state.silenceTimer);
    state.silenceTimer = null;
  }
  if (state.audioContext) {
    state.audioContext.close().catch(() => {});
    state.audioContext = null;
  }
  if (state.mediaRecorder && state.mediaRecorder.state === "recording") {
    state.mediaRecorder.stop();
  }
}

async function handleRecordingStopped() {
  if (!state.inCall || state.recordedChunks.length === 0) return;

  setStatus("processing");
  setOrb("processing");
  setCaption("VAI is thinking…");

  const audioBlob = new Blob(state.recordedChunks, { type: "audio/webm" });
  state.recordedChunks = [];

  const formData = new FormData();
  formData.append("session_id", state.sessionId);
  formData.append("audio", audioBlob, "speech.webm");

  try {
    const res = await fetch(`${API_BASE_URL}/api/call/process-voice`, {
      method: "POST",
      body: formData,
    });
    if (!res.ok) throw new Error(`process-voice failed: ${res.status}`);
    const data = await res.json();

    if (data.user_text && data.user_text !== "(silence)") {
      addBubble("user", data.user_text);
    }
    addBubble("agent", data.text);

    setCaption("VAI is speaking…");
    setOrb("speaking");
    await playAgentAudio(data.audio_base64);

    if (data.is_hangup) {
      endCall("agent");
      return;
    }

    if (state.inCall) beginListening();
  } catch (err) {
    console.error(err);
    setCaption("Lost connection to the voice agent.");
    endCall("error");
  }
}

// =====================================================================
// Audio playback (queued: caller awaits until playback finishes)
// =====================================================================
function playAgentAudio(base64Mp3) {
  return new Promise((resolve) => {
    if (!base64Mp3) {
      resolve();
      return;
    }
    el.agentAudio.src = `data:audio/mpeg;base64,${base64Mp3}`;
    el.agentAudio.onended = () => resolve();
    el.agentAudio.onerror = () => resolve();
    el.agentAudio.play().catch(() => resolve());
  });
}

// =====================================================================
// Data inspection panels
// =====================================================================
function statusTagClass(status) {
  return `tag status-${(status || "").toLowerCase()}`;
}
function sentimentTagClass(sentiment) {
  return `tag sentiment-${(sentiment || "neutral").toLowerCase()}`;
}

async function loadOrders() {
  try {
    const res = await fetch(`${API_BASE_URL}/api/orders`);
    const orders = await res.json();
    if (!Array.isArray(orders) || orders.length === 0) {
      el.ordersBody.innerHTML = `<tr><td colspan="4" class="table-empty">No orders found.</td></tr>`;
      return;
    }
    el.ordersBody.innerHTML = orders
      .map(
        (o) => `
        <tr>
          <td class="mono">${escapeHtml(o.id)}</td>
          <td>${escapeHtml(o.customer_name)}</td>
          <td><span class="${statusTagClass(o.status)}">${escapeHtml(o.status)}</span></td>
          <td class="mono">${escapeHtml(o.delivery_date || "—")}</td>
        </tr>`
      )
      .join("");
  } catch (err) {
    console.error(err);
    el.ordersBody.innerHTML = `<tr><td colspan="4" class="table-empty">Could not load orders.</td></tr>`;
  }
}

async function loadFeedback() {
  try {
    const res = await fetch(`${API_BASE_URL}/api/feedback`);
    const feedback = await res.json();
    if (!Array.isArray(feedback) || feedback.length === 0) {
      el.feedbackBody.innerHTML = `<tr><td colspan="4" class="table-empty">No feedback logged yet.</td></tr>`;
      return;
    }
    el.feedbackBody.innerHTML = feedback
      .map(
        (f) => `
        <tr>
          <td class="mono">${escapeHtml(f.order_id || "—")}</td>
          <td class="mono">${f.rating != null ? escapeHtml(String(f.rating)) : "—"}</td>
          <td><span class="${sentimentTagClass(f.sentiment)}">${escapeHtml(f.sentiment || "neutral")}</span></td>
          <td class="feedback-text">${escapeHtml(f.feedback_text || "—")}</td>
        </tr>`
      )
      .join("");
  } catch (err) {
    console.error(err);
    el.feedbackBody.innerHTML = `<tr><td colspan="4" class="table-empty">Could not load feedback.</td></tr>`;
  }
}

function escapeHtml(str) {
  const div = document.createElement("div");
  div.textContent = str ?? "";
  return div.innerHTML;
}

function spinRefreshIcon(button) {
  button.classList.remove("spinning");
  void button.offsetWidth; // restart animation
  button.classList.add("spinning");
}

el.refreshOrders.addEventListener("click", () => {
  spinRefreshIcon(el.refreshOrders);
  loadOrders();
});
el.refreshFeedback.addEventListener("click", () => {
  spinRefreshIcon(el.refreshFeedback);
  loadFeedback();
});

// =====================================================================
// Init
// =====================================================================
loadOrders();
loadFeedback();

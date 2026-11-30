// Mafia: the phone app. Plain JavaScript: no framework, no build step.
//
// How it works: after every change, the server sends this phone a complete
// "view" (everything this player is allowed to see). render() turns the latest
// view into the screen. Taps send small messages back. That's the whole loop.

const $ = (selector) => document.querySelector(selector);

// ------------------------------------------------------------------ state

const state = {
  seat: loadSeat(), // { room_code, player_id, token } or null
  view: null, // the latest view from the server
  version: 0, // version of that view, so an older one can never replace a newer one
  chat: [], // mafia chat messages, oldest first
  socket: null,
  clockOffset: 0, // server clock minus this phone's clock
  retries: 0, // failed reconnects in a row, for backoff
  reconnectTimer: null,
  revealed: false, // has the player tapped to see their role card?
  wakeLock: null,
};

const ROLE_INFO = {
  MAFIA: { title: "Mafia", blurb: "Each night, agree with your team on someone to eliminate. By day, blend in." },
  DOCTOR: { title: "Doctor", blurb: "Each night, save one player. Not the same person two nights in a row." },
  DETECTIVE: { title: "Detective", blurb: "Each night, check one player to learn whether they're Mafia." },
  VILLAGER: { title: "Villager", blurb: "Find the Mafia and vote them out. At night, name a suspect." },
};

const PHASE_TITLES = {
  LOBBY: "Lobby",
  ROLE_REVEAL: "Your role",
  NIGHT: "Night",
  DAWN: "Dawn",
  DISCUSSION: "Discussion",
  VOTING: "Voting",
  VERDICT: "Verdict",
  GAME_OVER: "Game over",
};

const NIGHT_PROMPTS = {
  MAFIA: "Choose who to eliminate",
  DOCTOR: "Choose who to save",
  DETECTIVE: "Choose who to investigate",
  VILLAGER: "Who do you suspect?",
};

// ---------------------------------------------------------------- storage
// localStorage keeps your seat on this device, so closing the browser and
// coming back puts you straight back in the game. Wrapped in try/catch
// because some browsers (private mode, strict settings) refuse storage.

function loadSeat() {
  try {
    return JSON.parse(localStorage.getItem("mafia.seat"));
  } catch {
    return null;
  }
}

function saveSeat(seat) {
  try {
    localStorage.setItem("mafia.seat", JSON.stringify(seat));
  } catch {}
}

function forgetSeat() {
  try {
    localStorage.removeItem("mafia.seat");
  } catch {}
  state.seat = null;
}

function rememberedName() {
  try {
    return localStorage.getItem("mafia.name") ?? "";
  } catch {
    return "";
  }
}

// ----------------------------------------------------------- DOM helpers

// h("button", { class: "primary", onclick: fn }, "Start") builds an element.
// Text always goes in as a text node, never as HTML, so a player who names
// themselves "<img onerror=...>" just gets that as their name, harmlessly.
function h(tag, props = {}, ...children) {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value === false || value == null) continue;
    if (key.startsWith("on")) el.addEventListener(key.slice(2), value);
    else if (key === "class") el.className = value;
    else el.setAttribute(key, value === true ? "" : value);
  }
  for (const child of children.flat()) {
    if (child == null || child === false) continue;
    el.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return el;
}

function badge(text, kind = "") {
  return h("span", { class: `badge ${kind}` }, text);
}

function playerById(view, id) {
  return view.players.find((p) => p.id === id);
}

function nameOf(view, id) {
  return playerById(view, id)?.name ?? "?";
}

function toast(text) {
  const el = h("div", { class: "toast", role: "status" }, text);
  document.body.append(el);
  setTimeout(() => el.remove(), 3000);
}

function setBanner(text) {
  const banner = $("#banner");
  banner.hidden = !text;
  banner.textContent = text ?? "";
}

function formatSeconds(total) {
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  return minutes ? `${minutes}:${String(seconds).padStart(2, "0")}` : `${seconds}s`;
}

// ------------------------------------------------------------ joining

async function post(url, body) {
  const response = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.message || "Something went wrong, please try again");
  return data;
}

async function sitDown(request, name) {
  try {
    const seat = await request();
    try {
      localStorage.setItem("mafia.name", name.trim());
    } catch {}
    state.seat = seat;
    saveSeat(seat);
    history.replaceState(null, "", `/?room=${seat.room_code}`);
    render();
    connect();
  } catch (error) {
    toast(error.message);
  }
}

function createRoom(name, reveal) {
  return sitDown(() => post("/rooms", { name, reveal_role_on_death: reveal }), name);
}

function joinRoom(name, code) {
  code = code.trim().toUpperCase();
  if (!code) return toast("Enter the room code");
  return sitDown(() => post(`/rooms/${encodeURIComponent(code)}/join`, { name }), name);
}

function leaveRoom() {
  if (!confirm("Leave this room on this phone? You'll need the code to join again.")) return;
  forgetSeat();
  clearTimeout(state.reconnectTimer);
  const socket = state.socket;
  state.socket = null; // set first, so onClose knows this close was on purpose
  socket?.close();
  state.view = null;
  state.version = 0;
  state.wakeLock?.release().catch(() => {});
  history.replaceState(null, "", "/");
  setBanner(null);
  render();
}

async function share(link, code) {
  if (navigator.share) {
    try {
      await navigator.share({ title: "Join my Mafia game", text: `Room code ${code}`, url: link });
    } catch {} // the player closed the share sheet
    return;
  }
  try {
    await navigator.clipboard.writeText(link);
    toast("Invite link copied");
  } catch {
    toast(link);
  }
}

// ------------------------------------------------------------ connection

function connect() {
  const seat = state.seat;
  if (!seat) return;
  const scheme = location.protocol === "https:" ? "wss" : "ws";
  const socket = new WebSocket(`${scheme}://${location.host}/ws/${seat.room_code}`);
  state.socket = socket;
  // The token goes in the first message, never in the URL, so it stays out of logs.
  socket.onopen = () => socket.send(JSON.stringify({ type: "auth", token: seat.token }));
  socket.onmessage = (event) => onMessage(JSON.parse(event.data));
  socket.onclose = (event) => onClose(socket, event);
}

function send(message) {
  if (state.socket?.readyState === WebSocket.OPEN) {
    state.socket.send(JSON.stringify(message));
  } else {
    toast("Not connected yet, reconnecting…");
  }
}

function onMessage(message) {
  if (message.type === "view") {
    if (message.version < state.version) return; // an old view arrived late: ignore it
    state.version = message.version;
    state.retries = 0;
    state.clockOffset = message.server_time - Date.now();
    setBanner(null);
    const previous = state.view;
    state.view = message.state;
    state.chat = message.state.mafia_chat ?? []; // a full view carries the whole chat history
    if (previous?.phase_id !== message.state.phase_id) onPhaseChange(previous !== null);
    render();
    requestWakeLock();
  } else if (message.type === "mafia_chat") {
    // One new message. Skip it if a full view already delivered it.
    if (!state.chat.some((m) => m.id === message.message.id)) state.chat.push(message.message);
    renderChat();
  } else if (message.type === "error") {
    toast(message.message);
  }
}

function onClose(socket, event) {
  if (socket !== state.socket) return; // an old socket we already replaced or closed on purpose
  state.socket = null;

  if (event.code === 4404) {
    // The server doesn't know this seat (the room expired). Retrying won't help.
    forgetSeat();
    state.view = null;
    state.version = 0;
    history.replaceState(null, "", "/");
    toast("That room has ended. Create or join a new one.");
    render();
    return;
  }
  if (event.code === 4409) {
    setBanner("This seat is now open in another tab or on another device.");
    return;
  }

  // Anything else is probably the network. Back off: 1s, 2s, 4s, 8s, then every 10s,
  // so a server that's down isn't hammered by every phone at once.
  const delay = Math.min(10_000, 1000 * 2 ** state.retries);
  state.retries += 1;
  setBanner("Connection lost. Reconnecting…");
  clearTimeout(state.reconnectTimer);
  state.reconnectTimer = setTimeout(connect, delay);
}

// Phones often kill connections while the screen is off. When the player
// comes back to the app, reconnect straight away instead of waiting.
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState !== "visible") return;
  if (state.seat && !state.socket) {
    clearTimeout(state.reconnectTimer);
    state.retries = 0;
    connect();
  }
  requestWakeLock();
});

// Keep the screen on during a game: a phone that goes to sleep drops its connection.
async function requestWakeLock() {
  if (!state.seat || !("wakeLock" in navigator) || document.visibilityState !== "visible") return;
  if (state.wakeLock && !state.wakeLock.released) return;
  try {
    state.wakeLock = await navigator.wakeLock.request("screen");
  } catch {} // not allowed right now (e.g. battery saver): the game still works
}

function onPhaseChange(wasPlaying) {
  state.revealed = false;
  // A buzz tells everyone the phase changed (not on the first view after opening the app).
  if (wasPlaying && navigator.vibrate) navigator.vibrate(150);
  window.scrollTo(0, 0);
}

// -------------------------------------------------------------- timer

function phaseSeconds(view) {
  const s = view.settings;
  const lengths = {
    ROLE_REVEAL: 10,
    NIGHT: s.night_seconds,
    DAWN: 6,
    DISCUSSION: s.discussion_seconds,
    VOTING: s.voting_seconds,
    VERDICT: 6,
  };
  return lengths[view.phase] ?? 0;
}

function updateTimer() {
  const view = state.view;
  const label = $("#timer");
  const bar = $("#timer-bar");
  if (!view || view.phase_ends_at == null) {
    label.textContent = "";
    bar.style.width = "0";
    return;
  }
  // Correct for this phone's clock being off, so every phone shows the same countdown.
  const left = Math.max(0, view.phase_ends_at - (Date.now() + state.clockOffset));
  label.textContent = formatSeconds(Math.ceil(left / 1000));
  const total = phaseSeconds(view) * 1000;
  bar.style.width = total ? `${Math.min(100, (left / total) * 100)}%` : "0";
}

setInterval(updateTimer, 250);

// ------------------------------------------------------------- render

function render() {
  const view = state.view;
  $("#phase").textContent = view ? PHASE_TITLES[view.phase] : "Mafia";
  $("#day").textContent = view?.day ? `Day ${view.day}` : "";
  document.body.dataset.phase = view ? view.phase : "HOME"; // CSS changes colours per phase
  $("#leave").hidden = !state.seat;

  let screen;
  if (!state.seat) screen = homeScreen();
  else if (!view) screen = connectingScreen();
  else screen = gameScreen(view);
  $("#screen").replaceChildren(screen);

  renderChat();
  updateTimer();
}

function gameScreen(view) {
  switch (view.phase) {
    case "LOBBY":
      return lobbyScreen(view);
    case "ROLE_REVEAL":
      return roleRevealScreen(view);
    case "NIGHT":
      return nightScreen(view);
    case "DAWN":
      return dawnScreen(view);
    case "DISCUSSION":
      return discussionScreen(view);
    case "VOTING":
      return votingScreen(view);
    case "VERDICT":
      return verdictScreen(view);
    case "GAME_OVER":
      return gameOverScreen(view);
    default:
      return h("p", {}, "Unknown phase. Try refreshing.");
  }
}

// --------------------------------------------------- shared components

function playerList(view, extras = () => []) {
  return h(
    "ul",
    { class: "players" },
    view.players.map((p) =>
      h(
        "li",
        { class: p.alive ? "" : "dead" },
        h("span", { class: `dot ${p.online ? "on" : ""}`, title: p.online ? "online" : "offline" }),
        h("span", { class: "name" }, p.name),
        ...extras(p),
      ),
    ),
  );
}

// A list of big buttons, one per player. The current choice is highlighted.
function pickList(players, chosenId, onPick, extras = () => [], isDisabled = () => false) {
  return h(
    "div",
    { class: "picks" },
    players.map((p) =>
      h(
        "button",
        { class: `pick ${p.id === chosenId ? "chosen" : ""}`, disabled: isDisabled(p), onclick: () => onPick(p) },
        h("span", { class: "name" }, p.name),
        ...extras(p),
      ),
    ),
  );
}

function roleBadge(role) {
  return badge(ROLE_INFO[role].title, role === "MAFIA" ? "mafia" : "");
}

function detectiveBadge(view, playerId) {
  const result = view.detective_results?.[playerId];
  if (result === undefined) return null;
  return result ? badge("Mafia", "mafia") : badge("Not Mafia", "good");
}

function votesCard(view) {
  const lines = Object.entries(view.votes).map(([voter, target]) =>
    h("li", {}, h("span", { class: "name" }, nameOf(view, voter)), target ? `→ ${nameOf(view, target)}` : "skipped"),
  );
  const waiting = view.players.filter((p) => p.alive && !(p.id in view.votes)).map((p) => p.name);
  return h(
    "section",
    { class: "card" },
    h("h2", {}, "Votes"),
    lines.length ? h("ul", { class: "players" }, lines) : h("p", { class: "muted" }, "No votes yet."),
    view.phase === "VOTING" && waiting.length > 0 && h("p", { class: "muted" }, `Waiting for: ${waiting.join(", ")}`),
  );
}

function spectating(view, text) {
  return h(
    "div",
    { class: "stack" },
    h("p", { class: "lead" }, text),
    h("section", { class: "card" }, h("h2", {}, "Players"), playerList(view)),
  );
}

// -------------------------------------------------------------- screens

function homeScreen() {
  const params = new URLSearchParams(location.search);
  const name = h("input", { placeholder: "Your name", maxlength: 20, autocomplete: "nickname", value: rememberedName() });
  const code = h("input", { id: "code", placeholder: "ROOM CODE", maxlength: 6, value: params.get("room") ?? "" });
  const reveal = h("input", { type: "checkbox" });
  return h(
    "div",
    { class: "stack" },
    h("p", { class: "lead" }, "A party game for 5 to 12 players, each on their own phone."),
    h("label", {}, "Your name", name),
    h(
      "section",
      { class: "card" },
      h("h2", {}, "Join a room"),
      code,
      h("button", { class: "primary", onclick: () => joinRoom(name.value, code.value) }, "Join"),
    ),
    h(
      "section",
      { class: "card" },
      h("h2", {}, "Start a new room"),
      h("label", { class: "row" }, reveal, "Reveal roles when players die"),
      h("button", { onclick: () => createRoom(name.value, reveal.checked) }, "Create room"),
    ),
  );
}

function connectingScreen() {
  return h("p", { class: "lead center" }, `Connecting to room ${state.seat.room_code}…`);
}

function lobbyScreen(view) {
  const you = view.you;
  const count = view.players.length;
  const enough = count >= 5;
  return h(
    "div",
    { class: "stack" },
    h(
      "section",
      { class: "card center" },
      h("p", { class: "muted" }, "Room code"),
      h("p", { class: "code" }, view.room_code),
      h("button", { onclick: () => share(`${location.origin}/?room=${view.room_code}`, view.room_code) }, "Invite players"),
    ),
    h(
      "section",
      { class: "card" },
      h("h2", {}, `Players (${count}/12)`),
      playerList(view, (p) => [p.is_host && badge("host"), p.id === you.id && badge("you")]),
    ),
    you.is_host ? hostSettings(view) : settingsSummary(view),
    you.is_host
      ? h(
          "button",
          { class: "primary", disabled: !enough, onclick: () => send({ type: "start_game" }) },
          enough ? "Start game" : `Need ${5 - count} more player${5 - count === 1 ? "" : "s"}`,
        )
      : h("p", { class: "muted center" }, "Waiting for the host to start…"),
  );
}

function updateSetting(key, value) {
  send({ type: "update_settings", changes: { [key]: value } });
}

function hostSettings(view) {
  const s = view.settings;
  const timer = (label, key, choices) => {
    const options = [...new Set([...choices, s[key]])].sort((a, b) => a - b);
    return h(
      "label",
      { class: "row spread" },
      label,
      h(
        "select",
        { onchange: (e) => updateSetting(key, Number(e.target.value)) },
        options.map((seconds) => h("option", { value: seconds, selected: s[key] === seconds }, formatSeconds(seconds))),
      ),
    );
  };
  return h(
    "section",
    { class: "card" },
    h("h2", {}, "Settings"),
    h(
      "label",
      { class: "row" },
      h("input", {
        type: "checkbox",
        checked: s.reveal_role_on_death,
        onchange: (e) => updateSetting("reveal_role_on_death", e.target.checked),
      }),
      "Reveal roles when players die",
    ),
    timer("Night", "night_seconds", [30, 45, 60, 90]),
    timer("Discussion", "discussion_seconds", [60, 120, 180, 300]),
    timer("Voting", "voting_seconds", [30, 45, 60, 90]),
  );
}

function settingsSummary(view) {
  const s = view.settings;
  return h(
    "p",
    { class: "muted center" },
    `Night ${formatSeconds(s.night_seconds)} · Discussion ${formatSeconds(s.discussion_seconds)} · ` +
      `Voting ${formatSeconds(s.voting_seconds)} · Roles ${s.reveal_role_on_death ? "revealed" : "hidden"} on death`,
  );
}

function roleRevealScreen(view) {
  const info = ROLE_INFO[view.you.role];
  const mates = view.players.filter((p) => p.role === "MAFIA" && p.id !== view.you.id).map((p) => p.name);
  // Hidden until tapped, so nobody nearby sees your role over your shoulder.
  const content = state.revealed
    ? [
        h("span", { class: "role-name" }, info.title),
        h("span", {}, info.blurb),
        view.you.role === "MAFIA" &&
          h("span", { class: "muted" }, mates.length ? `Your team: ${mates.join(", ")}` : "You are the only Mafia."),
      ]
    : [h("span", { class: "role-name" }, "Tap to see your role"), h("span", { class: "muted" }, "Make sure nobody is looking")];
  return h(
    "div",
    { class: "stack" },
    h(
      "button",
      {
        class: "card role-card",
        onclick: () => {
          state.revealed = !state.revealed;
          render();
        },
      },
      content,
    ),
    h("p", { class: "muted center" }, "Tap again to hide it. Night falls when the timer ends."),
  );
}

function nightScreen(view) {
  const you = view.you;
  if (!you.alive) return spectating(view, "Night has fallen. You're out of the game, so just watch.");

  const role = you.role;
  const targets = view.players.filter(
    (p) => p.alive && (p.id !== you.id || role === "DOCTOR") && !(role === "MAFIA" && p.role === "MAFIA"),
  );
  const mafiaPickers = (targetId) => {
    const names = Object.entries(view.mafia_votes ?? {})
      .filter(([, target]) => target === targetId)
      .map(([who]) => nameOf(view, who));
    return names.length ? badge(names.join(", "), "mafia") : null;
  };

  return h(
    "div",
    { class: "stack" },
    h("h2", {}, NIGHT_PROMPTS[role]),
    role === "DOCTOR" &&
      view.last_doctor_target &&
      h("p", { class: "muted" }, `You saved ${nameOf(view, view.last_doctor_target)} last night, so not them again.`),
    pickList(
      targets,
      you.night_choice,
      (p) => send({ type: "night_action", target: p.id, phase_id: view.phase_id }),
      (p) => [role === "MAFIA" && mafiaPickers(p.id), role === "DETECTIVE" && detectiveBadge(view, p.id)],
      (p) => role === "DOCTOR" && p.id === view.last_doctor_target,
    ),
    h(
      "p",
      { class: "muted center" },
      you.night_choice ? "You can change your pick until the night ends." : "Everyone picks at night, so nobody stands out.",
    ),
  );
}

function dawnScreen(view) {
  const victim = view.night_victim && playerById(view, view.night_victim);
  return h(
    "div",
    { class: "stack center" },
    h("p", { class: "big" }, victim ? `${victim.name} was killed in the night.` : "Nobody died last night."),
    victim?.role && h("p", {}, "Their role: ", roleBadge(victim.role)),
  );
}

function discussionScreen(view) {
  const you = view.you;
  const notes = Object.keys(view.detective_results ?? {});
  return h(
    "div",
    { class: "stack" },
    h("p", { class: "lead" }, "Talk it out. Who's lying?"),
    you.role === "DETECTIVE" &&
      notes.length > 0 &&
      h(
        "section",
        { class: "card" },
        h("h2", {}, "Your investigations"),
        h(
          "ul",
          { class: "players" },
          notes.map((id) => h("li", {}, h("span", { class: "name" }, nameOf(view, id)), detectiveBadge(view, id))),
        ),
      ),
    h(
      "section",
      { class: "card" },
      h("h2", {}, "Players"),
      playerList(view, (p) => [!p.alive && p.role && roleBadge(p.role)]),
    ),
    you.is_host && h("button", { onclick: () => send({ type: "skip_discussion" }) }, "Skip to voting"),
  );
}

function votingScreen(view) {
  const you = view.you;
  const alive = view.players.filter((p) => p.alive);
  const needed = Math.floor(alive.length / 2) + 1;
  const myVote = view.votes[you.id];
  const skipped = you.id in view.votes && myVote === null;
  const votesFor = (targetId) => Object.values(view.votes).filter((t) => t === targetId).length;

  return h(
    "div",
    { class: "stack" },
    h("p", { class: "lead" }, `${needed} votes needed to eliminate someone.`),
    you.alive
      ? pickList(
          alive.filter((p) => p.id !== you.id),
          myVote,
          (p) => send({ type: "vote", target: p.id, phase_id: view.phase_id }),
          (p) => [votesFor(p.id) > 0 && badge(`${votesFor(p.id)} vote${votesFor(p.id) === 1 ? "" : "s"}`)],
        )
      : h("p", { class: "muted" }, "You're out of the game, so you can't vote."),
    you.alive &&
      h(
        "button",
        { class: skipped ? "chosen" : "", onclick: () => send({ type: "vote", target: null, phase_id: view.phase_id }) },
        "Skip vote",
      ),
    votesCard(view),
  );
}

function verdictScreen(view) {
  const out = view.eliminated && playerById(view, view.eliminated);
  return h(
    "div",
    { class: "stack center" },
    h("p", { class: "big" }, out ? `${out.name} was voted out.` : "No majority, so nobody was voted out."),
    out?.role && h("p", {}, "Their role: ", roleBadge(out.role)),
    votesCard(view),
  );
}

function gameOverScreen(view) {
  return h(
    "div",
    { class: "stack" },
    h("p", { class: "big center" }, view.winner === "TOWN" ? "The town wins!" : "The Mafia win!"),
    h(
      "section",
      { class: "card" },
      h("h2", {}, "Everyone's roles"),
      playerList(view, (p) => [p.role && roleBadge(p.role)]),
    ),
    view.you.is_host
      ? h("button", { class: "primary", onclick: () => send({ type: "return_to_lobby" }) }, "Play again")
      : h("p", { class: "muted center" }, "Waiting for the host to start another game…"),
  );
}

// --------------------------------------------------------------- chat

function renderChat() {
  const view = state.view;
  const show = Boolean(view) && view.you.role === "MAFIA" && view.phase === "NIGHT";
  $("#chat").hidden = !show;
  if (!show) return;

  const log = $("#chat-log");
  log.replaceChildren(
    ...state.chat.map((m) => h("p", {}, h("b", {}, `${nameOf(view, m.sender_id)}: `), m.text)),
  );
  log.scrollTop = log.scrollHeight;
  $("#chat-text").disabled = !view.you.alive;
  $("#chat-send").disabled = !view.you.alive;
}

$("#chat-form").addEventListener("submit", (event) => {
  event.preventDefault(); // stop the browser reloading the page
  const input = $("#chat-text");
  const text = input.value.trim();
  if (!text) return;
  send({ type: "mafia_chat", text });
  input.value = "";
});

// ------------------------------------------------------------- startup

$("#leave").addEventListener("click", leaveRoom);

// Opening someone's invite link for a different room replaces your old seat.
const invitedTo = new URLSearchParams(location.search).get("room")?.toUpperCase();
if (invitedTo && state.seat && state.seat.room_code !== invitedTo) forgetSeat();

render();
if (state.seat) connect();

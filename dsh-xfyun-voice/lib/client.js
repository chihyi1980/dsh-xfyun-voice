/**
 * dsh-xfyun-voice — client half.
 *
 * The composer toolbar carries three controls:
 *
 *  1. Microphone (phase 1): one click records, the next click stops; the
 *     transcript is written into the draft and submitted.
 *  2. Speaker: spoken replies on/off (default on, persisted).
 *  3. Ear: conversation mode — the microphone stays open, local VAD detects
 *     speech, and an interruption stops playback, cancels the running turn and
 *     records the new utterance.
 *
 * All of it rides one WebSocket to `/xfyun-voice/ws`: PCM frames out for iat,
 * `speak` control in, 16 kHz PCM frames back for playback.
 */
window.__ModuleLoader__.load({
	id: "dsh-xfyun-voice",
	factory: (require) => {
		var module = { exports: {} };
		var exports = module.exports;
		Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });

		const React = require("react");
		const h = React.createElement;

		const SAMPLE_RATE = 16000;
		const FRAME_SAMPLES = 640; // 40 ms at 16 kHz
		const OPEN_TIMEOUT_MS = 5000;
		const FINAL_TIMEOUT_MS = 12000;
		/** Audio kept before speech onset so the first syllable is not clipped. */
		const PREROLL_MS = 400;
		/** Sustained level above threshold before a take starts. */
		const ATTACK_MS = 100;
		/** Sustained silence before a take is submitted. */
		const RELEASE_MS = 800;
		/** Extra margin while the assistant is talking, to survive speaker echo. */
		const ECHO_MARGIN_DB = 12;
		const DEFAULT_THRESHOLD_DB = -42;
		/** Slider range, and the clamp applied to whatever localStorage held. */
		const THRESHOLD_MIN_DB = -60;
		const THRESHOLD_MAX_DB = -32;
		/** While playing, a barge-in must be this much louder than the echo floor. */
		const ECHO_LIFT_DB = 9;
		/** Time constant of the echo-floor estimate (seconds). */
		const ECHO_FLOOR_TAU_S = 1.5;
		/**
		 * The first frames of a reply are the 0.12 s silent lead-in, so the floor
		 * estimate stays untrusted for this long after playback starts.
		 */
		const ECHO_ARM_MS = 300;
		/** While playing, a barge-in must stay above the limit this long. */
		const BARGE_HOLD_PLAYING_MS = 300;
		/** Microphone level reports to the host: at most one per 250 ms. */
		const LEVEL_REPORT_MS = 250;
		const TTS_KEY = "dsh-xfyun-voice:tts";
		const THRESHOLD_KEY = "dsh-xfyun-voice:threshold:v3";
		const VOICE_KEY = "dsh-xfyun-voice:tts-voice:v1";
		const SPEED_KEY = "dsh-xfyun-voice:tts-speed:v1";

		/**
		 * Must match the host's whitelist; the host drops anything else.
		 * Only voices this account really synthesises: unknown vcn values make the
		 * service answer the same default female voice, so they must not be offered.
		 */
		const SPEAK_VOICES = ["aisjiuxu", "xiaoyan", "aisxping", "aisjinger", "aisbabyxu"];
		const VOICE_LABELS = {
			aisjiuxu: "许久（男聲）",
			xiaoyan: "曉月（女聲・預設音色）",
			aisxping: "小萍（女聲・親和）",
			aisjinger: "小婧（女聲・甜美）",
			aisbabyxu: "許小寶（童聲）",
		};
		const DEFAULT_VCN = "aisjiuxu";
		const DEFAULT_SPEED = 65;
		const SPEED_MIN = 0;
		const SPEED_MAX = 100;

		const COLORS = {
			idle: { fg: "currentColor", bg: "transparent", border: "currentColor" },
			connecting: { fg: "var(--dsh-text-secondary, #888)", bg: "transparent", border: "var(--dsh-text-secondary, #888)" },
			recording: { fg: "#fff", bg: "#d93025", border: "#d93025" },
			listening: { fg: "#fff", bg: "#1a73e8", border: "#1a73e8" },
			finishing: { fg: "#fff", bg: "#b26a00", border: "#b26a00" },
			error: { fg: "#d93025", bg: "transparent", border: "#d93025" },
		};

		function readBoolean(key, fallback) {
			try {
				const value = window.localStorage.getItem(key);
				if (value === null) return fallback;
				return value === "1";
			} catch {
				return fallback;
			}
		}

		function writeBoolean(key, value) {
			try {
				window.localStorage.setItem(key, value ? "1" : "0");
			} catch {
				/* private mode: keep the in-memory value */
			}
		}

		function readNumber(key, fallback) {
			try {
				const raw = window.localStorage.getItem(key);
				if (raw === null) return fallback;
				const value = Number(raw);
				return Number.isFinite(value) ? value : fallback;
			} catch {
				return fallback;
			}
		}

		function writeNumber(key, value) {
			try {
				window.localStorage.setItem(key, String(value));
			} catch {
				/* private mode */
			}
		}

		function readString(key, fallback) {
			try {
				const value = window.localStorage.getItem(key);
				return value === null ? fallback : value;
			} catch {
				return fallback;
			}
		}

		function writeString(key, value) {
			try {
				window.localStorage.setItem(key, value);
			} catch {
				/* private mode: keep the in-memory value */
			}
		}

		/**
		 * A stored voice may predate the current whitelist (e.g. the retired
		 * `x4_lingyuzhao`, which the service silently played as the default female
		 * voice). Such a value is discarded — overwritten with the default, not
		 * merely ignored — so the dropdown and the audible voice always agree.
		 */
		function readVoice() {
			const stored = readString(VOICE_KEY, DEFAULT_VCN);
			if (SPEAK_VOICES.includes(stored)) return stored;
			writeString(VOICE_KEY, DEFAULT_VCN);
			return DEFAULT_VCN;
		}

		/** Speed is an integer 0-100; anything else becomes the default. */
		function clampSpeed(value) {
			if (!Number.isFinite(value)) return DEFAULT_SPEED;
			return Math.min(SPEED_MAX, Math.max(SPEED_MIN, Math.round(value)));
		}

		/** A stored threshold can predate the current slider: round and clamp it. */
		function clampThresholdDb(value) {
			return Math.min(THRESHOLD_MAX_DB, Math.max(THRESHOLD_MIN_DB, Math.round(value)));
		}

		/**
		 * Resolve the app root the page was served from.
		 *
		 * DSH mounts the SPA under a reverse-proxy prefix (`/b/main/`) and the
		 * document carries `<base href="./">`, so `document.baseURI` is correct
		 * while the URL sits at the root — but drifts if the SPA later pushes a
		 * deeper route. The bundle's own script URL always carries the real
		 * prefix, so prefer it and fall back to baseURI.
		 */
		let assetBase;
		function appBase() {
			if (assetBase !== undefined) return assetBase;
			const scripts = document.querySelectorAll("script[src]");
			for (const script of scripts) {
				const src = script.src;
				const marker = "/plugins/dsh-xfyun-voice/client.js";
				if (src.includes(marker)) {
					assetBase = src.slice(0, src.indexOf(marker) + 1);
					return assetBase;
				}
			}
			assetBase = document.baseURI;
			return assetBase;
		}

		/** Same base resolution DSH's own connection layer uses (`document.baseURI`). */
		function endpointUrl() {
			const url = new URL("xfyun-voice/ws", appBase());
			url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
			return url.href;
		}

		function openSocket(url, timeoutMs) {
			return new Promise((resolve, reject) => {
				if (typeof WebSocket !== "function") {
					reject(new Error("此環境不支援 WebSocket"));
					return;
				}
				const socket = new WebSocket(url);
				socket.binaryType = "arraybuffer";
				const timer = setTimeout(() => {
					try {
						socket.close();
					} catch {}
					reject(new Error("連線語音服務逾時"));
				}, timeoutMs);
				socket.onopen = () => {
					clearTimeout(timer);
					resolve(socket);
				};
				socket.onerror = () => {
					clearTimeout(timer);
					reject(new Error("無法連線語音服務"));
				};
				socket.onclose = () => {
					clearTimeout(timer);
					reject(new Error("語音服務連線中斷"));
				};
			});
		}

		/**
		 * Streaming linear resampler for contexts that refuse a 16 kHz rate.
		 * @returns a function mapping one Float32 block to 16 kHz samples.
		 */
		function makeResampler(sourceRate) {
			const step = sourceRate / SAMPLE_RATE;
			let carry = new Float32Array(0);
			let pos = 0;
			return (input) => {
				if (Math.abs(step - 1) < 1e-9) return input;
				const merged = new Float32Array(carry.length + input.length);
				merged.set(carry, 0);
				merged.set(input, carry.length);
				const out = new Float32Array(Math.max(0, Math.ceil(merged.length / step)));
				let written = 0;
				let i = pos;
				while (i < merged.length - 1) {
					const base = Math.floor(i);
					const frac = i - base;
					out[written++] = merged[base] * (1 - frac) + merged[base + 1] * frac;
					i += step;
				}
				const consumed = Math.min(Math.floor(i), merged.length);
				carry = merged.slice(consumed);
				pos = i - consumed;
				return out.subarray(0, written);
			};
		}

		function toInt16(samples) {
			const out = new Int16Array(samples.length);
			for (let i = 0; i < samples.length; i++) {
				const value = samples[i] < -1 ? -1 : samples[i] > 1 ? 1 : samples[i];
				out[i] = value < 0 ? value * 0x8000 : value * 0x7fff;
			}
			return out;
		}

		function concatInt16(left, right) {
			if (left.length === 0) return right;
			if (right.length === 0) return left;
			const out = new Int16Array(left.length + right.length);
			out.set(left, 0);
			out.set(right, left.length);
			return out;
		}

		/** RMS level of one float block, in dBFS. */
		function dbfs(samples) {
			let sum = 0;
			for (let i = 0; i < samples.length; i++) sum += samples[i] * samples[i];
			const rms = Math.sqrt(sum / Math.max(1, samples.length));
			return 20 * Math.log10(rms + 1e-7);
		}

		/**
		 * PCM playback queue over one AudioContext.
		 *
		 * Each arriving frame becomes its own AudioBuffer scheduled right after
		 * the previous one, so audio starts on the first frame instead of waiting
		 * for the whole reply. `stop()` is the barge-in path: it kills every
		 * scheduled source and drops the queue.
		 */
		function createSpeaker(diag = () => {}) {
			let ctx;
			let nextTime = 0;
			let carry = new Uint8Array(0);
			let pending = [];
			let playing = false;
			let gestureHooked = false;
			/** Blocks scheduled and their summed duration, for this utterance. */
			let blocks = 0;
			let seconds = 0;
			/** Bumped by stop(): a node ending after that is not a real drain. */
			let generation = 0;
			let stallTimer;
			const nodes = new Set();
			const listeners = new Set();

			const publish = (value) => {
				if (value === playing) return;
				playing = value;
				for (const listener of listeners) {
					try {
						listener(value);
					} catch {}
				}
			};

			const ensureContext = () => {
				if (ctx !== undefined) return ctx;
				const AudioContextClass = window.AudioContext ?? window.webkitAudioContext;
				if (AudioContextClass === undefined) return undefined;
				try {
					ctx = new AudioContextClass({ sampleRate: SAMPLE_RATE });
				} catch {
					try {
						ctx = new AudioContextClass();
					} catch {
						return undefined;
					}
				}
				return ctx;
			};

			const armGesture = () => {
				if (gestureHooked) return;
				gestureHooked = true;
				const kick = () => {
					window.removeEventListener("pointerdown", kick, true);
					window.removeEventListener("keydown", kick, true);
					gestureHooked = false;
					try {
						void ctx?.resume?.();
					} catch {}
					flush();
				};
				window.addEventListener("pointerdown", kick, true);
				window.addEventListener("keydown", kick, true);
			};

			const schedule = (block) => {
				const audio = ensureContext();
				if (audio === undefined) return;
				const buffer = audio.createBuffer(1, block.length, SAMPLE_RATE);
				const channel = buffer.getChannelData(0);
				for (let i = 0; i < block.length; i++) channel[i] = block[i] / 32768;
				const source = audio.createBufferSource();
				source.buffer = buffer;
				source.connect(audio.destination);
				// The first block waits a little so a gap between tts requests
				// inside one reply does not become an audible stutter.
				const lead = nextTime === 0 ? 0.12 : 0.02;
				const at = Math.max(audio.currentTime + lead, nextTime);
				source.start(at);
				nextTime = at + buffer.duration;
				blocks += 1;
				seconds += buffer.duration;
				const startedIn = generation;
				if (blocks === 1) {
					diag(`play.begin blocks=1 audio=${audio.state}`);
				} else if (blocks % 100 === 0) {
					diag(
						`play.progress blocks=${blocks} sec=${seconds.toFixed(1)} audio=${audio.state} next=${(nextTime - audio.currentTime).toFixed(1)}`,
					);
				}
				nodes.add(source);
				publish(true);
				source.onended = () => {
					nodes.delete(source);
					if (nodes.size === 0) {
						// A node killed by stop() also ends here; only an untouched
						// generation means the utterance really played out.
						if (startedIn === generation) {
							diag(`play.drain blocks=${blocks} sec=${seconds.toFixed(1)}`);
						}
						publish(false);
					}
				};
			};

			const flush = () => {
				const audio = ensureContext();
				if (audio === undefined) return;
				if (audio.state !== "running") {
					try {
						void audio.resume?.();
					} catch {}
				}
				if (audio.state !== "running") {
					diag("play.suspended armGesture=1");
					armGesture();
					return;
				}
				// A suspended context would have scheduled everything in the past;
				// restart the clock so the first block is heard in full.
				if (nextTime < audio.currentTime) nextTime = 0;
				const queued = pending;
				pending = [];
				for (const block of queued) schedule(block);
			};

			return {
				/** Append one binary frame (16 kHz / 16 bit mono) from the host. */
				push(data) {
					const bytes = new Uint8Array(data);
					if (bytes.length === 0) return;
					const merged = new Uint8Array(carry.length + bytes.length);
					merged.set(carry, 0);
					merged.set(bytes, carry.length);
					const usable = merged.length - (merged.length % 2);
					carry = merged.slice(usable);
					if (usable === 0) return;
					const samples = new Int16Array(merged.buffer, merged.byteOffset, usable / 2);
					const block = Int16Array.from(samples);
					const audio = ensureContext();
					if (audio !== undefined && audio.state === "running") schedule(block);
					else pending.push(block);
					if (audio !== undefined && audio.state !== "running") flush();
					// A gap inside one reply (host synthesising the next chunk, or a
					// dead stream) leaves blocks queued with nothing scheduled. One
					// line per gap, 0.8 s in.
					if (stallTimer !== undefined) clearTimeout(stallTimer);
					stallTimer = setTimeout(() => {
						stallTimer = undefined;
						if (pending.length > 0) {
							diag(`play.stall pending=${pending.length} audio=${ctx !== undefined ? ctx.state : "none"}`);
						}
					}, 800);
				},
				/** Forget buffered audio after a `speak-start` for a different reply. */
				reset() {
					carry = new Uint8Array(0);
					pending = [];
					nextTime = 0;
					blocks = 0;
					seconds = 0;
					if (stallTimer !== undefined) {
						clearTimeout(stallTimer);
						stallTimer = undefined;
					}
				},
				stop(reason = "unknown") {
					generation += 1;
					if (stallTimer !== undefined) {
						clearTimeout(stallTimer);
						stallTimer = undefined;
					}
					for (const node of nodes) {
						try {
							node.stop();
						} catch {}
					}
					nodes.clear();
					carry = new Uint8Array(0);
					pending = [];
					nextTime = 0;
					diag(`play.stop reason=${reason} blocks=${blocks} sec=${seconds.toFixed(1)} scheduled=${blocks}`);
					publish(false);
				},
				busy() {
					return nodes.size > 0 || pending.length > 0;
				},
				onChange(listener) {
					listeners.add(listener);
					return () => listeners.delete(listener);
				},
				dispose() {
					listeners.clear();
					this.stop("dispose");
					if (stallTimer !== undefined) {
						clearTimeout(stallTimer);
						stallTimer = undefined;
					}
					try {
						void ctx?.close?.();
					} catch {}
					ctx = undefined;
				},
			};
		}

		/**
		 * One lazily-opened WebSocket shared by iat takes and spoken replies.
		 * Message payloads are handed to every subscriber: binary frames go to
		 * the speaker, JSON control messages to the component.
		 */
		function createLink(urlFor) {
			let socket;
			let opening;
			const handlers = new Set();
			/** Diag budget: 40 lines per 10 s, 400 ms de-duplication, 300 chars. */
			const DIAG_LIMIT = 40;
			const DIAG_WINDOW_MS = 10000;
			const DIAG_DEDUPE_MS = 400;
			const DIAG_MAX_CHARS = 300;
			let diagText = "";
			let diagAt = 0;
			let diagWindowAt = 0;
			let diagCount = 0;
			let diagLimited = false;
			/** Lines produced while the socket was down; replayed on the next open. */
			const diagDeferred = [];

			const current = () => (socket !== undefined && socket.readyState === 1 ? socket : undefined);

			const post = (message) => {
				const ready = current();
				if (ready === undefined) return false;
				try {
					ready.send(JSON.stringify(message));
					return true;
				} catch {
					return false;
				}
			};

			/**
			 * Report one client-side diagnostic line to the host journal.
			 * Numbers and state names only: never user text or audio.
			 */
			const sendDiag = (text) => {
				const line = String(text ?? "").slice(0, DIAG_MAX_CHARS);
				if (line === "") return;
				const now = Date.now();
				// The same line repeated (a stall report per chunk) is noise.
				if (line === diagText && now - diagAt < DIAG_DEDUPE_MS) return;
				diagText = line;
				diagAt = now;
				if (now - diagWindowAt >= DIAG_WINDOW_MS) {
					diagWindowAt = now;
					diagCount = 0;
					diagLimited = false;
				}
				if (diagCount >= DIAG_LIMIT) {
					if (!diagLimited) {
						diagLimited = true;
						const notice = { type: "client-log", text: "diag rate-limited" };
						if (!post(notice)) {
							diagDeferred.push(notice.text);
							if (diagDeferred.length > 8) diagDeferred.shift();
						}
					}
					return;
				}
				diagCount += 1;
				if (post({ type: "client-log", text: line })) return;
				// A close report has no live socket yet: keep the tail for the reopen.
				diagDeferred.push(line);
				if (diagDeferred.length > 8) diagDeferred.shift();
			};

			const dispatch = (event) => {
				const data = event.data;
				for (const handler of handlers) {
					try {
						handler(data);
					} catch {}
				}
			};

			const ensure = () => {
				if (socket !== undefined && socket.readyState === 1) return Promise.resolve(socket);
				if (opening !== undefined) return opening;
				opening = openSocket(urlFor(), OPEN_TIMEOUT_MS).then(
					(ready) => {
						opening = undefined;
						if (socket !== undefined && socket !== ready) {
							try {
								socket.close();
							} catch {}
						}
						socket = ready;
						ready.binaryType = "arraybuffer";
						ready.onmessage = dispatch;
						ready.onerror = () => {
							sendDiag("link.closed code=0 wasClean=0");
						};
						ready.onclose = (event) => {
							if (socket === ready) socket = undefined;
							const code = typeof event?.code === "number" ? event.code : 0;
							sendDiag(`link.closed code=${code} wasClean=${event?.wasClean === true ? 1 : 0}`);
						};
						while (diagDeferred.length > 0) {
							try {
								ready.send(JSON.stringify({ type: "client-log", text: diagDeferred.shift() }));
							} catch {
								break;
							}
						}
						return ready;
					},
					(error) => {
						opening = undefined;
						throw error;
					},
				);
				return opening;
			};

			return {
				ensure,
				sendDiag,
				current,
				send(message) {
					return post(message);
				},
				sendBinary(payload) {
					const ready = this.current();
					if (ready === undefined) return false;
					try {
						ready.send(payload);
						return true;
					} catch {
						return false;
					}
				},
				onMessage(handler) {
					handlers.add(handler);
					return () => handlers.delete(handler);
				},
				close() {
					const ready = socket;
					socket = undefined;
					if (ready !== undefined) {
						ready.onmessage = null;
						ready.onclose = null;
						ready.onerror = null;
						try {
							ready.close();
						} catch {}
					}
				},
			};
		}

		function MicIcon(props) {
			return h(
				"svg",
				{ viewBox: "0 0 16 16", width: 16, height: 16, "aria-hidden": true, focusable: "false" },
				h("path", {
					fill: "currentColor",
					d: "M8 1.5a2.2 2.2 0 0 0-2.2 2.2v4.1a2.2 2.2 0 0 0 4.4 0V3.7A2.2 2.2 0 0 0 8 1.5Zm-3.6 6a.7.7 0 0 0-1.4 0 5 5 0 0 0 4.3 4.93V14H5.2a.7.7 0 0 0 0 1.4h5.6a.7.7 0 0 0 0-1.4H8.7v-1.57A5 5 0 0 0 13 7.5a.7.7 0 0 0-1.4 0 3.6 3.6 0 0 1-7.2 0Z",
				}),
			);
		}

		function SpeakerIcon(props) {
			return h(
				"svg",
				{ viewBox: "0 0 16 16", width: 16, height: 16, "aria-hidden": true, focusable: "false" },
				h("path", {
					fill: "currentColor",
					d: "M8.6 2.1 5.4 4.7H3.2a1 1 0 0 0-1 1v4.6a1 1 0 0 0 1 1h2.2l3.2 2.6a.6.6 0 0 0 1-.47V2.57a.6.6 0 0 0-1-.47Z",
				}),
				props.muted
					? h("path", {
							fill: "none",
							stroke: "currentColor",
							strokeWidth: 1.3,
							strokeLinecap: "round",
							d: "M11 6l3 4M14 6l-3 4",
						})
					: h("path", {
							fill: "none",
							stroke: "currentColor",
							strokeWidth: 1.2,
							strokeLinecap: "round",
							d: "M10.9 5.3a3.6 3.6 0 0 1 0 5.4M12.8 3.6a6.1 6.1 0 0 1 0 8.8",
						}),
			);
		}

		function EarIcon(props) {
			return h(
				"svg",
				{ viewBox: "0 0 16 16", width: 16, height: 16, "aria-hidden": true, focusable: "false" },
				h("path", {
					fill: "none",
					stroke: "currentColor",
					strokeWidth: 1.4,
					strokeLinecap: "round",
					strokeLinejoin: "round",
					d: "M2.4 11V8a5.6 5.6 0 0 1 11.2 0v3",
				}),
				h("rect", { x: 1.2, y: 9, width: 3, height: 4.4, rx: 1.3, fill: "currentColor" }),
				h("rect", { x: 11.8, y: 9, width: 3, height: 4.4, rx: 1.3, fill: "currentColor" }),
			);
		}

		function IconButton(props) {
			const { label, active, onClick, disabled, children } = props;
			const fg = active ? "#1a73e8" : "currentColor";
			return h(
				"button",
				{
					type: "button",
					"aria-label": label,
					"aria-pressed": active === true,
					title: label,
					onMouseDown: (event) => event.preventDefault(),
					onClick,
					disabled: disabled === true,
					style: {
						display: "inline-flex",
						alignItems: "center",
						justifyContent: "center",
						width: 28,
						height: 28,
						padding: 0,
						borderRadius: 999,
						border: `1px solid ${active ? fg : "transparent"}`,
						background: "transparent",
						color: fg,
						cursor: disabled === true ? "progress" : "pointer",
						opacity: disabled === true ? 0.5 : 1,
						transition: "color 120ms ease, border-color 120ms ease",
					},
				},
				children,
			);
		}

		/* ---------------- voice core: one per page ---------------- */

		/**
		 * Bridge a component to the core snapshot. `useSyncExternalStore` is the
		 * right primitive when the React build has it; older builds fall back to
		 * a plain subscription.
		 */
		const useSnapshotStore =
			typeof React.useSyncExternalStore === "function"
				? (core) => React.useSyncExternalStore(core.subscribe, core.getSnapshot, core.getSnapshot)
				: (core) => {
						const [value, setValue] = React.useState(core.getSnapshot);
						React.useEffect(() => core.subscribe(() => setValue(core.getSnapshot())), []);
						return value;
					};

		/**
		 * The voice core lives at module scope, not inside the React tree.
		 *
		 * The composer re-renders (and remounts its toolbar slot) whenever the
		 * conversation streams; a core owned by the component was therefore
		 * rebuilt several times a minute, and every teardown closed the socket
		 * and stopped the speaker mid-reply. One page, one socket, one speaker:
		 * the component only renders the snapshot and forwards clicks.
		 */
		let voiceCore;
		let pagehideBound = false;

		function loadThreshold() {
			const stored = readNumber(THRESHOLD_KEY, DEFAULT_THRESHOLD_DB);
			const loaded = clampThresholdDb(stored);
			if (loaded !== stored) writeNumber(THRESHOLD_KEY, loaded);
			return loaded;
		}

		function loadVoice() {
			const loaded = readVoice();
			writeString(VOICE_KEY, loaded);
			return loaded;
		}

		function loadSpeed() {
			const stored = readNumber(SPEED_KEY, DEFAULT_SPEED);
			const loaded = clampSpeed(stored);
			if (loaded !== stored) writeNumber(SPEED_KEY, loaded);
			return loaded;
		}

		function createVoiceCore() {
			const subscribers = new Set();
			let snapshot;

			/** Everything the toolbar draws; the single source of truth. */
			const state = {
				phase: "idle",
				hint: "",
				speaking: false,
				ttsOn: readBoolean(TTS_KEY, true),
				convOn: false,
				threshold: loadThreshold(),
				voice: loadVoice(),
				speed: loadSpeed(),
				/** Session this page is bonded to; foreign replies are ignored. */
				sessionId: undefined,
			};

			const buildSnapshot = () => ({
				phase: state.phase,
				hint: state.hint,
				speaking: state.speaking,
				ttsOn: state.ttsOn,
				convOn: state.convOn,
				threshold: state.threshold,
				voice: state.voice,
				speed: state.speed,
			});

			const getSnapshot = () => {
				if (snapshot === undefined) snapshot = buildSnapshot();
				return snapshot;
			};

			const emit = () => {
				snapshot = buildSnapshot();
				for (const listener of subscribers) {
					try {
						listener();
					} catch {}
				}
			};

			const subscribe = (listener) => {
				subscribers.add(listener);
				return () => subscribers.delete(listener);
			};

			const setPhase = (next) => {
				if (state.phase === next) return;
				state.phase = next;
				emit();
			};

			const setHint = (next) => {
				const text = next ?? "";
				if (state.hint === text) return;
				state.hint = text;
				emit();
			};

			const setSpeaking = (next) => {
				if (state.speaking === next) return;
				state.speaking = next;
				emit();
			};

			const link = createLink(endpointUrl);
			const speaker = createSpeaker((text) => link.sendDiag(text));

			const prefs = { ttsOn: state.ttsOn, sessionId: undefined };
			/** Current voice/speed, so a handler can send the pair without stale state. */
			const speakPrefs = { vcn: state.voice, speed: state.speed };
			const send = { inputActions: undefined, sendPrompt: undefined, sessionId: undefined };
			let appContext;
			let graph;
			let take;
			let conv;
			/** Turn cancellation requested by a manual take, awaited before sending. */
			let manualCancel;

			/** Send one recognized transcript to the session. */
			const sendTranscript = async (text) => {
				const clean = text.trim();
				if (clean === "") return false;
				if (typeof send.sendPrompt === "function") {
					await send.sendPrompt(clean);
					return true;
				}
				const actions = send.inputActions;
				if (actions === undefined || typeof actions.setDraft !== "function") return false;
				actions.setDraft(clean);
				await new Promise((resolve) => setTimeout(resolve, 90));
				actions.submit?.();
				return true;
			};

			/* ---------------- microphone graph ---------------- */

			const pumpFrames = (capture) => {
				while (capture.pending.length >= FRAME_SAMPLES) {
					const frame = capture.pending.slice(0, FRAME_SAMPLES);
					capture.pending = capture.pending.slice(FRAME_SAMPLES);
					if (!link.sendBinary(frame.buffer)) {
						// Socket not ready: keep the samples, the pump retries on open.
						capture.pending = concatInt16(frame, capture.pending);
						return;
					}
				}
			};

			const pushPreRoll = (capture, pcm) => {
				if (pcm.length === 0) return;
				capture.preRoll.push(pcm);
				capture.preRollBytes += pcm.byteLength;
				const limit = PREROLL_MS * 32;
				while (capture.preRollBytes > limit && capture.preRoll.length > 1) {
					const removed = capture.preRoll.shift();
					capture.preRollBytes -= removed.byteLength;
				}
			};

			const takePreRoll = (capture) => {
				let merged = new Int16Array(0);
				for (const block of capture.preRoll) merged = concatInt16(merged, block);
				capture.preRoll = [];
				capture.preRollBytes = 0;
				return merged;
			};

			const failTake = (current, message) => {
				if (take !== current) return;
				clearTimeout(current.finalTimer);
				take = undefined;
				manualCancel = undefined;
				link.send({ type: "mic", active: false });
				if (conv !== undefined) {
					conv.recording = false;
					conv.aboveMs = 0;
					conv.belowMs = 0;
					setPhase("listening");
				} else {
					// Push-to-talk owns a temporary capture; conversation mode keeps it.
					releaseGraph();
					setPhase("error");
				}
				setHint(message);
			};

			const finishTake = (current, text) => {
				if (take !== current) return;
				clearTimeout(current.finalTimer);
				take = undefined;
				link.send({ type: "mic", active: false });
				if (conv !== undefined) {
					conv.recording = false;
					conv.aboveMs = 0;
					conv.belowMs = 0;
					setPhase("listening");
					const pending = conv.cancelTurn;
					conv.cancelTurn = undefined;
					setHint(text.trim() === "" ? "沒有辨識到語音" : "");
					Promise.resolve(pending)
						.catch(() => {})
						.then(() => sendTranscript(text))
						.catch((error) => {
							setHint(error instanceof Error ? error.message : String(error));
						});
					return;
				}
				releaseGraph();
				setPhase("idle");
				// A manual take may have cancelled the running turn; let that land
				// before the new prompt, exactly like the conversation path does.
				const pending = manualCancel;
				manualCancel = undefined;
				Promise.resolve(pending)
					.catch(() => {})
					.then(() => sendTranscript(text))
					.catch((error) => {
						setPhase("error");
						setHint(error instanceof Error ? error.message : String(error));
					});
			};

			const startTake = (preRoll) => {
				if (take !== undefined) return;
				if (graph === undefined) return;
				const current = {
					finalTimer: undefined,
					stopRequested: false,
				};
				take = current;
				graph.pending = preRoll;
				setPhase("recording");
				setHint("");
				link.ensure().then(
					(socket) => {
						if (take !== current) return;
						socket.send(JSON.stringify({ type: "start" }));
						socket.send(JSON.stringify({ type: "mic", active: true }));
						// A new take must not inherit audio captured before it started.
						pumpFrames(graph);
					},
					(error) => failTake(current, error instanceof Error ? error.message : String(error)),
				);
			};

			const stopTake = () => {
				if (take === undefined) return;
				if (take.stopRequested) return;
				take.stopRequested = true;
				if (conv === undefined) setPhase("finishing");
				if (graph !== undefined && graph.pending.length > 0) {
					const tail = graph.pending;
					link.sendBinary(tail.buffer.slice(tail.byteOffset, tail.byteOffset + tail.byteLength));
					graph.pending = new Int16Array(0);
				}
				if (!link.send({ type: "stop" })) {
					failTake(take, "語音服務連線中斷");
					return;
				}
				take.finalTimer = setTimeout(() => failTake(take, "辨識逾時"), FINAL_TIMEOUT_MS);
			};

			/**
			 * Conversation-mode VAD: onset starts a take, sustained silence ends it.
			 *
			 * While the assistant is playing, the absolute threshold alone is not
			 * enough — speaker echo sits above it on a quiet microphone. A second,
			 * relative test compares the level with an estimate of that echo and
			 * fires as soon as the user is clearly louder than the assistant.
			 * That estimate is not taken from the silent lead-in before the first
			 * block, and a barge-in must stay above it instead of only peaking.
			 */
			const feedVad = (level, ms) => {
				if (conv === undefined) return;
				const playing = speaker.busy();
				const now = Date.now();
				if (!playing) {
					// One estimate per playback: the next reply may play at another
					// volume, and a stale floor would mask the user's voice.
					conv.echoFloorDb = undefined;
					conv.echoFloorArmedAt = 0;
					conv.wasPlaying = false;
					conv.echoGuardReported = false;
				} else {
					if (!conv.wasPlaying) {
						// Playback just started: the level at this instant is the
						// 0.12 s silent lead-in, not the speaker's echo. Trusting it
						// would pin the floor near silence and make the lift useless,
						// so drop the estimate and wait before absorbing any level.
						conv.wasPlaying = true;
						conv.echoFloorDb = -Infinity;
						conv.echoFloorArmedAt = now;
						conv.echoGuardReported = false;
					}
					if (!conv.recording && now - conv.echoFloorArmedAt >= ECHO_ARM_MS) {
						// Exponential moving average, 1.5 s time constant. The first
						// sample after arming seeds it, since -Infinity cannot blend.
						const alpha = 1 - Math.exp(-ms / 1000 / ECHO_FLOOR_TAU_S);
						conv.echoFloorDb = Number.isFinite(conv.echoFloorDb)
							? conv.echoFloorDb + alpha * (level - conv.echoFloorDb)
							: level;
					}
				}
				const effThreshold = conv.threshold + (playing ? ECHO_MARGIN_DB : 0);
				// Playing: the louder of the absolute threshold and our own echo + lift.
				// An unarmed floor (-Infinity) leaves only the absolute threshold.
				const limit =
					playing && Number.isFinite(conv.echoFloorDb)
						? Math.max(effThreshold, conv.echoFloorDb + ECHO_LIFT_DB)
						: effThreshold;
				if (conv.recording) {
					if (level < limit) conv.belowMs += ms;
					else conv.belowMs = 0;
					if (conv.belowMs >= RELEASE_MS) {
						conv.recording = false;
						conv.belowMs = 0;
						stopTake();
					}
					return;
				}
				// A take is still being transcribed: no new one may start yet.
				if (take !== undefined) return;
				// While we speak a single echo burst must not cut the reply short, so
				// the level has to stay above the limit instead of only peaking once.
				const holdMs = playing ? BARGE_HOLD_PLAYING_MS : ATTACK_MS;
				if (level > limit) conv.aboveMs += ms;
				else conv.aboveMs = 0;
				if (conv.aboveMs >= holdMs) {
					conv.aboveMs = 0;
					conv.belowMs = 0;
					conv.recording = true;
					link.sendDiag(
						`vad.barge db=${level.toFixed(1)} thr=${effThreshold.toFixed(1)} playing=${playing ? 1 : 0}`,
					);
					// beginBargeIn interrupts only while a reply is audible; with
					// silence playing this is a plain take onset.
					void beginBargeIn();
					return;
				}
				// Blocked while playing: say so once per playback, so a reply that is
				// cut short by the gate is distinguishable from one that never was.
				if (playing && !conv.echoGuardReported) {
					conv.echoGuardReported = true;
					link.sendDiag(
						`vad.echo-guard db=${level.toFixed(1)} thr=${effThreshold.toFixed(1)} lift=${ECHO_LIFT_DB.toFixed(1)}`,
					);
				}
			};

			/**
			 * Send the current microphone level to the host so the threshold can
			 * be calibrated against real rooms. Numbers only: no audio, no text.
			 */
			const reportLevel = (capture, level) => {
				const now = Date.now();
				if (now - capture.levelReportAt < LEVEL_REPORT_MS) return;
				capture.levelReportAt = now;
				const floor = conv?.echoFloorDb;
				link.send({
					type: "vad-level",
					db: Math.round(level * 10) / 10,
					playing: speaker.busy() ? 1 : 0,
					threshold: conv !== undefined ? conv.threshold : state.threshold,
					floor: floor === undefined || floor === null ? null : Math.round(floor * 10) / 10,
				});
			};

			const onAudio = (capture, event) => {
				const input = event.inputBuffer.getChannelData(0);
				const samples = capture.resample(input);
				if (samples.length === 0) return;
				const pcm = toInt16(samples);
				const ms = (input.length / capture.ctx.sampleRate) * 1000;
				const taking = take !== undefined && !take.stopRequested;
				if (taking) {
					capture.pending = concatInt16(capture.pending, pcm);
					// A long outage must not grow memory without bound.
					if (capture.pending.length > SAMPLE_RATE * 2) {
						capture.pending = capture.pending.slice(capture.pending.length - SAMPLE_RATE * 2);
					}
					pumpFrames(capture);
				} else {
					pushPreRoll(capture, pcm);
				}
				const level = dbfs(input);
				if (conv !== undefined) feedVad(level, ms);
				reportLevel(capture, level);
			};

			const ensureGraph = async () => {
				if (graph !== undefined) return graph;
				const stream = await navigator.mediaDevices.getUserMedia({
					audio: {
						channelCount: 1,
						echoCancellation: true,
						noiseSuppression: true,
						autoGainControl: true,
					},
				});
				const AudioContextClass = window.AudioContext ?? window.webkitAudioContext;
				let captureCtx;
				try {
					captureCtx = new AudioContextClass({ sampleRate: SAMPLE_RATE });
				} catch {
					captureCtx = new AudioContextClass();
				}
				await captureCtx.resume();
				const source = captureCtx.createMediaStreamSource(stream);
				const processor = captureCtx.createScriptProcessor(1024, 1, 1);
				const gain = captureCtx.createGain();
				gain.gain.value = 0; // keep the graph pulling without echoing the mic
				source.connect(processor);
				processor.connect(gain);
				gain.connect(captureCtx.destination);
				const capture = {
					stream,
					ctx: captureCtx,
					source,
					processor,
					gain,
					resample: makeResampler(captureCtx.sampleRate),
					pending: new Int16Array(0),
					preRoll: [],
					preRollBytes: 0,
					/** Wall clock of the last level report sent to the host. */
					levelReportAt: 0,
				};
				processor.onaudioprocess = (event) => onAudio(capture, event);
				graph = capture;
				console.debug(
					`[xfyun-voice] capture ready audioCtx.state=${captureCtx.state} sampleRate=${captureCtx.sampleRate}`,
				);
				return capture;
			};

			/** Release the capture graph only; playback owns a different context. */
			const releaseGraph = () => {
				const capture = graph;
				graph = undefined;
				if (capture === undefined) return;
				try {
					capture.processor.onaudioprocess = null;
					capture.processor.disconnect();
				} catch {}
				try {
					capture.source.disconnect();
				} catch {}
				try {
					capture.gain.disconnect();
				} catch {}
				for (const track of capture.stream.getTracks()) {
					try {
						track.stop();
					} catch {}
				}
				try {
					void capture.ctx.close();
				} catch {}
			};

			/* ---------------- turn interruption ---------------- */

			const cancelTurn = () => {
				const target = send.sessionId;
				const scoped = appContext?.sessions?.scope(target);
				const conversation = scoped?.get("conversation");
				if (conversation !== undefined && typeof conversation.cancel === "function") {
					return conversation.cancel();
				}
				return Promise.reject(new Error("找不到可取消的會話"));
			};

			/**
			 * The user started speaking.
			 *
			 * Only while a reply is actually audible is this a barge-in: silence
			 * playback, stop host-side synthesis, cancel the running turn, then
			 * record. With nothing playing there is nothing to interrupt — the
			 * user is simply answering a reply they have not heard yet (or
			 * waiting for one), so cancelling the turn here would abort it and
			 * their answer would never arrive. That case only starts a take.
			 */
			const beginBargeIn = async () => {
				if (conv === undefined) return;
				if (take !== undefined) {
					conv.recording = false;
					return;
				}
				const playing = speaker.busy();
				if (playing) {
					speaker.stop("barge-in");
					link.send({ type: "speak-cancel" });
					try {
						conv.cancelTurn = cancelTurn();
					} catch {
						conv.cancelTurn = undefined;
					}
				}
				const preRoll = graph !== undefined ? takePreRoll(graph) : new Int16Array(0);
				startTake(preRoll);
				setHint(playing ? "偵測到發言，已停止朗讀並取消回覆" : "偵測到發言，開始收音");
			};

			/* ---------------- server messages ---------------- */

			const onServerMessage = (data) => {
				if (typeof data !== "string") {
					speaker.push(data);
					return;
				}
				let message;
				try {
					message = JSON.parse(data);
				} catch {
					return;
				}
				switch (message.type) {
					case "speak-start": {
						// A reply for a session this page is not showing: leave the
						// audio already playing alone instead of cutting it short.
						const session = typeof message.session === "string" ? message.session : undefined;
						if (session !== undefined && session !== state.sessionId) {
							link.sendDiag(
								`speak.ignore session=${session} current=${state.sessionId ?? "(none)"}`,
							);
							return;
						}
						// A new reply replaces whatever is still being heard.
						speaker.stop("speak-start-replace");
						speaker.reset();
						console.debug(`[xfyun-voice] speak-start id=${message.id ?? ""}`);
						return;
					}
					case "speak-end":
						return;
					case "speak-error":
						setHint(message.message ?? "朗讀失敗");
						return;
					case "speak-settings-ack": {
						// Trust the host's value: it may have clamped or rejected ours.
						const settings = message.settings;
						if (settings === null || typeof settings !== "object") return;
						const nextVoice = SPEAK_VOICES.includes(settings.vcn) ? settings.vcn : speakPrefs.vcn;
						const nextSpeed =
							typeof settings.speed === "number" && Number.isFinite(settings.speed)
								? clampSpeed(settings.speed)
								: speakPrefs.speed;
						speakPrefs.vcn = nextVoice;
						speakPrefs.speed = nextSpeed;
						writeString(VOICE_KEY, nextVoice);
						writeNumber(SPEED_KEY, nextSpeed);
						state.voice = nextVoice;
						state.speed = nextSpeed;
						emit();
						return;
					}
					case "partial": {
						if (take !== undefined && conv !== undefined) setHint(String(message.text ?? ""));
						return;
					}
					case "final": {
						if (take === undefined) return;
						finishTake(take, String(message.text ?? ""));
						return;
					}
					case "error": {
						if (take !== undefined) failTake(take, message.message ?? "語音服務錯誤");
						else setHint(message.message ?? "語音服務錯誤");
						return;
					}
					case "cancelled":
						return;
					default:
						return;
				}
			};

			/* ---------------- settings ---------------- */

			/** Push the current voice/speed to the host once the socket is up. */
			const sendSpeakSettings = () => {
				link.ensure().then(
					(socket) =>
						socket.send(
							JSON.stringify({ type: "speak-settings", vcn: speakPrefs.vcn, speed: speakPrefs.speed }),
						),
					() => {},
				);
			};

			const setTtsOn = (next) => {
				if (state.ttsOn === next) return;
				state.ttsOn = next;
				prefs.ttsOn = next;
				writeBoolean(TTS_KEY, next);
				emit();
				link.ensure().then(
					(socket) => socket.send(JSON.stringify({ type: "speak-mode", enabled: next })),
					() => {},
				);
				if (!next) {
					speaker.stop("tts-off");
					link.send({ type: "speak-cancel" });
				}
			};

			const setThreshold = (next) => {
				const value = clampThresholdDb(next);
				writeNumber(THRESHOLD_KEY, value);
				if (conv !== undefined) conv.threshold = value;
				if (state.threshold === value) return;
				state.threshold = value;
				emit();
			};

			const setVoice = (next) => {
				const value = SPEAK_VOICES.includes(next) ? next : DEFAULT_VCN;
				speakPrefs.vcn = value;
				writeString(VOICE_KEY, value);
				if (state.voice !== value) {
					state.voice = value;
					emit();
				}
				sendSpeakSettings();
			};

			const setSpeed = (next) => {
				const value = clampSpeed(next);
				speakPrefs.speed = value;
				writeNumber(SPEED_KEY, value);
				if (state.speed !== value) {
					state.speed = value;
					emit();
				}
				sendSpeakSettings();
			};

			/** Point the host at this session; the reply must follow the slot. */
			const setSession = (sessionId) => {
				if (sessionId === undefined) return;
				prefs.sessionId = sessionId;
				state.sessionId = sessionId;
				link.ensure().then(
					(socket) => socket.send(JSON.stringify({ type: "speak-focus", sessionId })),
					() => {},
				);
			};

			/** Let the component hand over the per-render props (no emit). */
			const attach = (props) => {
				appContext = props.appContext;
				send.inputActions = props.inputActions;
				send.sendPrompt = props.sendPrompt;
				send.sessionId = props.sessionId;
			};

			/* ---------------- conversation mode ---------------- */

			const stopConversation = () => {
				if (take !== undefined) {
					clearTimeout(take.finalTimer);
					take = undefined;
					link.send({ type: "cancel" });
					link.send({ type: "mic", active: false });
				}
				conv = undefined;
				releaseGraph();
				setPhase("idle");
				setHint("");
			};

			const startConversation = async () => {
				setPhase("listening");
				setHint("");
				try {
					conv = {
						threshold: state.threshold,
						recording: false,
						aboveMs: 0,
						belowMs: 0,
						/** Moving estimate of the level heard while we play (dBFS). */
						echoFloorDb: undefined,
						/** When the floor became trustworthy for this playback. */
						echoFloorArmedAt: 0,
						/** Whether playback was already audible on the previous frame. */
						wasPlaying: false,
						/** One `vad.echo-guard` line per playback. */
						echoGuardReported: false,
						cancelTurn: undefined,
					};
					await ensureGraph();
					await link.ensure();
					if (conv === undefined) return;
					setPhase("listening");
				} catch (error) {
					conv = undefined;
					releaseGraph();
					setPhase("error");
					setHint(error instanceof Error ? error.message : String(error));
					setConvOn(false);
				}
			};

			const setConvOn = (next) => {
				if (state.convOn === next) return;
				state.convOn = next;
				emit();
				if (next) void startConversation();
				else if (conv !== undefined) stopConversation();
			};

			/* ---------------- manual push-to-talk ---------------- */

			const startManual = async () => {
				if (take !== undefined) return;
				setHint("");
				// The user is speaking into the microphone: close the assistant's
				// mouth the same way the VAD barge-in does — playback, host-side
				// synthesis, then the running turn. Only when something is actually
				// playing, and at most once (the take guard above drops repeats).
				if (speaker.busy()) {
					speaker.stop("manual-interrupt");
					link.send({ type: "speak-cancel" });
					try {
						manualCancel = Promise.resolve(cancelTurn()).catch(() => {});
					} catch {
						manualCancel = undefined;
					}
				}
				setPhase("connecting");
				try {
					await ensureGraph();
					startTake(new Int16Array(0));
				} catch (error) {
					releaseGraph();
					setPhase("error");
					setHint(error instanceof Error ? error.message : String(error));
				}
			};

			/* ---------------- wiring ---------------- */

			link.onMessage(onServerMessage);
			speaker.onChange(setSpeaking);
			link.sendDiag("core.create");

			// Tell the host the current switches so spoken replies line up.
			link.ensure().then(
				(socket) => {
					socket.send(JSON.stringify({ type: "speak-mode", enabled: prefs.ttsOn }));
					if (prefs.sessionId) {
						socket.send(JSON.stringify({ type: "speak-focus", sessionId: prefs.sessionId }));
					}
					socket.send(
						JSON.stringify({
							type: "speak-settings",
							vcn: speakPrefs.vcn,
							speed: speakPrefs.speed,
						}),
					);
				},
				() => {},
			);

			/** Page teardown only: close the socket and the playback context. */
			const dispose = () => {
				if (take !== undefined) {
					clearTimeout(take.finalTimer);
					take = undefined;
				}
				conv = undefined;
				releaseGraph();
				link.close();
				speaker.dispose();
			};

			return {
				link,
				subscribe,
				getSnapshot,
				attach,
				setSession,
				setTtsOn,
				setThreshold,
				setVoice,
				setSpeed,
				setConvOn,
				startManual,
				stopManual: stopTake,
				isBusy: () => speaker.busy(),
				dispose,
			};
		}

		/** Lazily build the page's single voice core, and hook page teardown once. */
		function getVoiceCore() {
			if (voiceCore !== undefined) return voiceCore;
			voiceCore = createVoiceCore();
			if (
				!pagehideBound &&
				typeof window !== "undefined" &&
				typeof window.addEventListener === "function"
			) {
				pagehideBound = true;
				window.addEventListener("pagehide", () => {
					const core = voiceCore;
					if (core !== undefined) core.dispose();
				});
			}
			return voiceCore;
		}

		/** Test hook: tear the singleton down so each case starts from zero. */
		function resetVoiceCoreForTests() {
			const core = voiceCore;
			voiceCore = undefined;
			if (core !== undefined) core.dispose();
		}

		function MicButton(props) {
			const core = getVoiceCore();
			core.attach(props);
			const view = useSnapshotStore(core);
			const { phase, hint, ttsOn, convOn, threshold, voice, speed, speaking } = view;

			// Mount/unmount is a diagnostic only. The core outlives it: closing the
			// link or disposing the speaker here is what used to cut every reply
			// short at the first sentence.
			React.useEffect(() => {
				core.link.sendDiag("ui.mount");
				return () => {
					core.link.sendDiag(`ui.unmount busy=${core.isBusy() ? 1 : 0}`);
				};
			}, []);

			// Point the host at this session whenever the slot is (re)bound.
			React.useEffect(() => {
				core.setSession(props.sessionId);
			}, [props.sessionId]);

			const onMicClick = () => {
				if (convOn) {
					core.setConvOn(false);
					return;
				}
				if (phase === "idle" || phase === "error") void core.startManual();
				else if (phase === "recording") core.stopManual();
			};

			const onSpeakerClick = () => {
				core.setTtsOn(!ttsOn);
			};

			const onEarClick = () => {
				core.setConvOn(!convOn);
			};

			const onVoiceChange = (event) => {
				core.setVoice(event.target.value);
			};

			const onSpeedChange = (event) => {
				core.setSpeed(Number(event.target.value));
			};

			const palette = COLORS[convOn && phase === "idle" ? "listening" : phase] ?? COLORS.idle;
			const label =
				convOn && phase !== "recording"
					? "對話模式：點一下結束"
					: phase === "idle"
						? "語音輸入：點一下開始"
						: phase === "recording"
							? "語音輸入：點一下停止"
							: phase === "connecting"
								? "正在連線…"
								: phase === "finishing"
									? "正在辨識…"
									: "語音輸入發生錯誤";

			const button = h(
				"button",
				{
					type: "button",
					"aria-label": label,
					"aria-pressed": phase === "recording" || convOn,
					title: hint === "" ? label : `${label}（${hint}）`,
					onMouseDown: (event) => event.preventDefault(),
					onClick: onMicClick,
					disabled: phase === "connecting" || phase === "finishing",
					style: {
						display: "inline-flex",
						alignItems: "center",
						justifyContent: "center",
						width: 28,
						height: 28,
						padding: 0,
						borderRadius: 999,
						border: `1px solid ${palette.border}`,
						background: palette.bg,
						color: palette.fg,
						cursor: phase === "connecting" || phase === "finishing" ? "progress" : "pointer",
						opacity: phase === "connecting" || phase === "finishing" ? 0.6 : 1,
						transition: "background 120ms ease, color 120ms ease",
					},
				},
				h(MicIcon),
			);

			const speakerButton = h(
				IconButton,
				{
					label: ttsOn ? "朗讀：開（點一下關閉）" : "朗讀：關（點一下開啟）",
					active: ttsOn,
					onClick: onSpeakerClick,
				},
				h(SpeakerIcon, { muted: !ttsOn }),
			);

			const earButton = h(
				IconButton,
				{
					label: convOn ? "對話模式：開（常開麥克風）" : "對話模式：關",
					active: convOn,
					onClick: onEarClick,
					disabled: phase === "connecting",
				},
				h(EarIcon, {}),
			);

			const slider = convOn
				? h("input", {
						type: "range",
						min: THRESHOLD_MIN_DB,
						max: THRESHOLD_MAX_DB,
						step: 1,
						value: threshold,
						"aria-label": "收音門檻（dBFS）",
						title: `收音門檻 ${threshold} dBFS`,
						onMouseDown: (event) => event.stopPropagation(),
						onChange: (event) => core.setThreshold(Number(event.target.value)),
						style: { width: 64, accentColor: "#1a73e8", cursor: "pointer" },
					})
				: null;

			const voiceSelect = convOn
				? h(
						"select",
						{
							value: voice,
							"aria-label": "音色",
							title: "音色",
							onMouseDown: (event) => event.stopPropagation(),
							onChange: onVoiceChange,
							style: {
								fontSize: 12,
								maxWidth: 168,
								padding: "1px 2px",
								borderRadius: 4,
								border: "1px solid var(--dsh-border, #ccc)",
								background: "transparent",
								color: "inherit",
								cursor: "pointer",
							},
						},
						SPEAK_VOICES.map((value) => h("option", { key: value, value }, VOICE_LABELS[value])),
					)
				: null;

			const speedSlider = convOn
				? h("input", {
						type: "range",
						min: SPEED_MIN,
						max: SPEED_MAX,
						step: 5,
						value: speed,
						"aria-label": "語速",
						title: `語速 ${speed}`,
						onMouseDown: (event) => event.stopPropagation(),
						onChange: onSpeedChange,
						style: { width: 64, accentColor: "#1a73e8", cursor: "pointer" },
					})
				: null;

			const hintNode =
				hint === ""
					? null
					: h(
							"span",
							{
								role: "status",
								style: {
									fontSize: 12,
									color: phase === "error" ? "#d93025" : "var(--dsh-text-secondary, #888)",
									whiteSpace: "nowrap",
									maxWidth: 260,
									overflow: "hidden",
									textOverflow: "ellipsis",
								},
							},
							hint,
						);

			return h(
				"span",
				{ style: { display: "inline-flex", alignItems: "center", gap: 4 } },
				button,
				earButton,
				speakerButton,
				speaking
					? h(
							"span",
							{
								role: "status",
								style: { fontSize: 11, color: "var(--dsh-text-secondary, #888)", whiteSpace: "nowrap" },
							},
							"朗讀中",
						)
					: null,
				slider,
				voiceSelect,
				speedSlider,
				hintNode,
			);
		}

		/** Required services for the composer toolbar slot. */
		const inject = ["slots", "sessions"];

		const BUILTIN_MIC_STYLE_ID = "xfyun-hide-builtin-mic";

		/**
		 * Hide the built-in dictation button (`.bt-mic`): this plugin's own
		 * microphone replaces it, and the built-in one only reports that speech
		 * is unavailable. `.bt-voice` (the wave icon) is left alone.
		 */
		function hideBuiltinMic() {
			if (typeof document === "undefined") return;
			if (document.getElementById(BUILTIN_MIC_STYLE_ID) !== null) return;
			const style = document.createElement("style");
			style.id = BUILTIN_MIC_STYLE_ID;
			style.textContent = ".bt-mic { display: none !important; }";
			(document.head ?? document.documentElement).appendChild(style);
		}

		/**
		 * Mount the voice controls into the composer's leading control group.
		 * @param ctx - client cordis context.
		 */
		function apply(ctx) {
			hideBuiltinMic();
			ctx.slots.inject("conversation.input.left", () =>
				ctx.slots.register(
					{
						name: "conversation.input.left",
						id: "xfyun-voice",
						order: 40,
						inject: (sessionId) => ({
							appContext: ctx,
							sendPrompt: async (text) => {
								const scoped = ctx.sessions.scope(sessionId);
								const conversation = scoped?.get("conversation");
								if (conversation === undefined || typeof conversation.send !== "function") {
									throw new Error("會話服務不可用，無法送出");
								}
								await conversation.send(text);
							},
						}),
					},
					MicButton,
				),
			);
		}

		exports.name = "dsh-xfyun-voice";
		exports.apply = apply;
		exports.inject = inject;
		exports.resetVoiceCoreForTests = resetVoiceCoreForTests;
		return module.exports;
	},
});

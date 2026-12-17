# Realtime model sessions in Duya

Skydive is an experience reference, not a dependency. OpenAI publicly identifies GPT-6.1 Terra and describes continuous desktop video, native streaming audio, and visual guidance; this does not establish that it uses the public OpenAI Realtime API. Duya's first adapter uses the public Gemini Live API and sends sampled frames, not full-motion screen video.

## Boundaries

- **ModelRuntime** resolves the explicit provider and model, authenticates using the existing trusted Host account store, and opens a realtime adapter independently of `complete()`. A completion-compatible model or URL is not automatically a realtime model/URL. The initial direct route is Gemini Developer API with a first-party key and `gemini-4-live`.
- **Realtime adapter** translates provider data and reports its own capabilities. Gemini Live accepts raw PCM16 microphone audio and discrete frames; OpenAI Realtime accepts explicit image items and has different output cancellation/truncation semantics. Neither shim claims the other's semantics.
- **Live Harness** should own the product workflow (when to expose screen, listen, annotate or speak). A trusted Host must own model connections. A future Kernel binding should authorize, track, cancel and revoke the session; the media flow must not send every audio chunk and video frame through the journal. Neither the renderer nor the Agent should be given permanent provider credentials.
- **Screen/mic capture** is a separate, explicit user action. Start with a selected Fedora demo window and separately enabled microphone. Show what is being shared, stop on picker/track closure, stop playback and close the provider on explicit Stop, and do not retain raw capture by default. No input automation is required for the first guidance demo.

## First end-to-end target

Use a non-sensitive demo window. Ask aloud what button is shown, change the window without restarting the model session, then ask again. Accept only if the response follows the new screen, interruption drops stale queued audio, and Stop ends capture and provider traffic. Record first useful audio time; don't assert equivalence with Skydive or automatic reconnect. Provider fixture tests are not confirmation that a live API key, desktop capture or user-facing UI works.

## Primary sources

- [OpenAI Skydive announcement](https://openai.com/index/meet-skydive/) and [system card](https://deploymentsafety.openai.com/gpt-6-1-terra/skydive).
- [Gemini 4 Live](https://aistudio.google.com/docs/models/gemini-4-live), [media capabilities](https://aistudio.google.com/docs/live-api/capabilities), and [session lifecycle](https://aistudio.google.com/docs/live-api/session-management).
- [OpenAI Realtime conversations](https://developers.openai.com/api/docs/guides/realtime-conversations).

## What the public implementations prove

- [Opensky Gemini wire adapter](https://github.com/saadkamal/opensky/blob/8e02d71570c2984d508da64df018b8362bdc672f/app/gemini-wire.js) implements Google Live as a single audio/frame session. The [author's benchmark](https://github.com/saadkamal/opensky/tree/8e02d71570c2984d508da64df018b8362bdc672f#what-if-the-screen-changes-while-i-talk) changed blue to red during generated speech. Both models reported red in 4/4 runs each; 1.31 s (Google Gemini 4 Live) and 1.16 s (OpenRouter Gemini 3.8 Live) measure speech-end to ready action request, **not** time to a completed UI change. Routes are different; this is not a controlled ranking of model speed.
- [Freefall OpenAI Realtime source](https://github.com/walidboulanouar/freefall/blob/b015caacb838178b6cb7855e0b2e413e052725a5/src/freefall/live/openai.py) sends discrete image items and prunes old ones. Its [decision adapter](https://github.com/walidboulanouar/freefall/blob/b015caacb838178b6cb7855e0b2e413e052725a5/src/freefall/decide/openai_decisions.py) calls a separate endpoint; it does not replace desktop safety or scheduling.
- [OpenAI Decisions](https://developers.openai.com/api/docs/guides/decisions) is for bounded classification and scoring, not streaming, arbitrary JSON structured outputs, or authorization. Good candidates are task-completion evidence or whether the user addressed the agent. Uncertain decisions must never grant privileges or approve an action. A user stop must not wait for inference.

For a future action bench, record capture timestamp, model receipt of the updated view, first **complete** action proposal, dispatch, and observed UI effect separately. Meaningful action proposals require a complete schema-valid event and a still-current target; streaming must never execute partial arguments. Don't treat any of these latencies as first useful spoken audio.

## Wiring the Live engine in a trusted Host

The shared provider path is opt-in. Construct the coordinator in trusted Host
code; resolve the profile from a user-reviewed selection and do not pass a
provider credential to an Actor, a renderer, or a persisted message:

```ts
const runtime = createHostModelRuntime(dataDir);
const coordinator = createHostLiveSessionCoordinator({
  conn: authorizedLiveConnection,
  mode: "observe",
  host: { open: options => runtime.openRealtimeSession(reviewedProfile, options) },
  output: { onTextDelta, onAudioDelta },
});
await coordinator.start();
// Feed only the media source explicitly selected by the user.
// Call coordinator.stop() on window teardown or permission revocation.
```

`observe` acquires no desktop control lease. For the Gemini route, `control`
requires a separately authorized scope; complete tool calls use the existing
Kernel policy and native preemption gate. Gemini tool cancellation and
matched results are part of the adapter contract; the adapter never executes
a tool itself or replays old calls. OpenAI remains observe-only until the
missing provider/tool and interruption semantics are implemented. The legacy
Gemini path stays selectable; the shared path does not promise session
resumption yet. The normal Desktop launcher and default Live CLI do not
automatically select the shared route.

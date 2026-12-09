---
name: phone-calls
description: "Make outgoing phone calls, and pull up or cancel call sessions, over Twilio voice"
compatibility: "Designed for Cadet personal assistants"
metadata:
  emoji: "📞"
  cadet:
    display-name: "Phone Calls"
    category: "voice"
    includes:
      - "twilio-setup"
      - "public-ingress"
    activation-hints:
      - "Phone calling setup, Twilio config, placing outbound calls"
      - "Do NOT improvise Twilio setup from general knowledge"
    avoid-when:
      - "Don't confuse with voice-setup (local PTT/mic) or guardian-verify-setup"
---

You help the user place and manage outbound AI voice calls. Twilio credential
storage and phone number provisioning are handled by the **twilio-setup**
skill; voice selection by the **elevenlabs-voice** skill. Both must be done
before calls connect.

## Before your first call

Calls must be enabled and Twilio fully configured. Verify quickly:

```bash
assistant config get calls.enabled
assistant config get twilio.accountSid
assistant credentials inspect --service twilio --field auth_token --json
assistant config get twilio.phoneNumber
```

If `calls.enabled` is not `true`, set it (`assistant config set calls.enabled
true`) and make sure Twilio setup is complete — otherwise every call attempt
fails with a "Calls feature is disabled" error.

## External identity

When speaking on behalf of your user during calls, refer to yourself as an
"assistant" (not "AI assistant"). Use your user's name and pronouns from
their user persona file (`users/<slug>.md`). Don't volunteer that you are an
AI unless directly asked.

## Placing a call

Use the `call_start` tool:

- `phone_number` — destination, E.164 or near enough to normalize (`(415)
  555-1234` works; `+14155551234` is ideal).
- `task` — REQUIRED. What the call should accomplish, in one concrete
  sentence. The voice assistant works this task conversationally; a vague
  task produces a vague call.
- `context` — optional background the caller needs (names, dates, order
  numbers, the user's own number if they should be called back).
- `caller_identity_mode` — `assistant_number` (default) presents the
  assistant's Twilio number; `user_number` presents the user's.

Setup is asynchronous: `call_start` returns once the dial begins, not when
the conversation ends. **Capture the `Call Conversation ID` it returns** —
you need it for `call_status` and `call_end`.

## Working a live call

- `call_status` with the session id shows progress, duration, any error, and
  — when the caller is waiting on an answer — the pending question and its
  id.
- `call_end` with the session id cancels a call that is still pending or
  active; pass `end_reason` for the transcript.
- Poll `call_status` between turns rather than in a tight loop; calls run
  minutes, not seconds. When the task completes, the call ends on its own.

## Limitations to be upfront about

- Outbound only from here: inbound calls are answered by the gateway's own
  flow, not by these tools.
- One active call per number: if a guardian voice verification call is
  running for the same number, wait for it to finish — starting a call over
  it disrupts both.
- The callee hears a synthesized voice and may hang up; report the call's
  final status and transcript honestly.

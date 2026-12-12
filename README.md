# Idea Inbox

A tiny phone app for catching ideas the moment you have them (type, talk, or snap a photo)
and then actually getting them done.

- **Capture fast:** tap the big mic button to record, tap again to stop. You see live sound bars while it records.
  The recording is saved, then turned into text right on your phone (free, private; the speech model
  downloads once, about 75 MB). You can also type or snap a photo.
- **Smart sorting (typed or spoken):** words like "tomorrow", "friday", "next week", "in 3 days" or "12/20" set a due date.
  "!", "urgent", "asap", "important" make it High priority; "someday", "maybe" make it Low.
- **Focus tab:** shows what's due, ideas you haven't checked off after a few days (they resurface),
  and high-priority items. Tap the circle to check one off.
- **All open tab:** everything not done, sorted by date or priority.
- **Tap any idea** to change priority, set a due date, snooze it 3 days, edit, or delete.
- **Works offline.** Ideas are stored only on your phone. Use ⋯ → Download backup now and then.

Runs free on GitHub Pages. No accounts, no servers, no costs.

Speech-to-text uses [Transformers.js](https://github.com/huggingface/transformers.js) (Apache-2.0) with
ONNX Runtime Web (MIT) and the Whisper base.en model, all running in the browser (loaded from the jsDelivr CDN).

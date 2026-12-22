# Gym

Gym lets a Guardian review a correction before saving it as a local Lesson.
Install this directory as the `gym` plugin under the workspace's `plugins/`
directory, preserving the executable bit on `bin/gym`.

From a Cadet conversation, run the following through the Bash tool.

```sh
gym lessons propose --feedback "Default lunch to 60 minutes unless I specify a duration."
```

The command returns a request ID immediately. The Guardian can edit the text
and choose **Save lesson** or **Dismiss**. Dismissing leaves no Lesson.

Gym writes the approved wording to `data/lessons/<requestId>.json` inside
the installed plugin. Retries leave the first file intact. The Lesson's
`messageId` identifies the Guardian's decision in the conversation. Gym does
not yet identify the original mistake, generate a training task or update weights.

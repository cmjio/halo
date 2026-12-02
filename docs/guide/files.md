---
title: Files
---

# Files: images, documents, audio and video

A pipeline can take files: photos, PDFs, Word files, slide decks, emails, spreadsheets as CSV, recordings, videos and YouTube links. A model the file reaches gets it in the best form it can read.

```halo
agent Inspector [anthropic/claude-sonnet-4-5]
  system "You assess damage from photos."

pipeline Assess(photo: Image, note: String) -> Result:
  photo |> Inspector.assess("What is damaged, and how badly? The owner says: {{note}}")
```

```bash
halo run assess.halo --arg photo=./dent.jpg --arg note="hit a post"
```

`Image`, `Document`, `Audio` and `Video` are types like `String`. A file is a value that flows through the pipeline, and wherever a model sees it, the model gets the file.

## One rule

**A file goes to a model as itself when the model can take it, and otherwise as what the model can read:**

| File | A model that takes it gets | Any other model gets |
|---|---|---|
| Image | the picture | (every provider here except Replicate takes images) |
| PDF | the PDF | |
| Word, PowerPoint, Excel, email, CSV, Markdown, HTML, JSON, text | | its text, in the prompt |
| PowerPoint, with LibreOffice installed | its text, plus the deck as a PDF | its text |
| Audio | the recording (Gemini) | its transcript |
| Video | the video (Gemini) | its transcript, and a frame every few seconds |
| YouTube link | the video (Gemini) | an error: Halo doesn't download YouTube videos |

You write `file |> Agent.look()` either way. Turning a file into text, a transcript or frames is a step the run records, named `Media.text`, `Media.transcript` or `Media.digest`: it shows in Studio, `halo test` mocks it, and `halo replay` answers it from the recording, so a replay needs neither the file nor a transcription service.

## Where a model sees a file

A file goes to a model whenever it is part of what the prompt was built from:

```halo
photo |> Eye.look("What is in it?")                                     // the flowing value
"x" |> Eye.compare("What changed between {{before}} and {{after}}?")    // placed in the text
email |> Clerk.assess("Assess this claim.")                             // inside an object (an email's attachments)
q |> Eye.look(tool: Tab)                                                // in a tool's result
```

In the text of the prompt, each file reads as a label, and the file itself is sent just before the text with the same label in front of it:

```
Task: compare

What changed between [image: before.jpg #3fa2c1] and [image: after.jpg #9b07de]?
```

A workbook (`.xlsx`) is read as text: each sheet under its name, as CSV. Numbers are the values the file stores (a cell showing `12%` reads `0.12`, and a formula reads the value Excel last computed), and a cell formatted as a date reads as an ISO date. Hidden sheets are marked `(hidden)`. Charts, images, comments and macros are ignored. Halo reads at most 200,000 non-empty cells and 100 sheets of a workbook, and refuses one whose XML inflates past 50 MB.

A document read as text appears in the prompt under its label: `The text (from [document: q3.pptx #2b9e0a]):`. A recording: `The transcript (from [audio: call.mp3 #81c4d2]):`. A video: `What the video shows (from [video: demo.mp4 #77ae10]):`, with its length, what is said, and each frame's label and time.

An agent that calls tools (`tools: [...]`) is shown the images its tools return, such as a `Chrome.screenshot`, and can pass a file it was shown to a tool by writing its label or its id (`#3fa2c1`).

## Types and fields

| Type | Accepts | Fields |
|---|---|---|
| `Image` | PNG, JPEG, GIF, WebP | `type`, `size`, `name`, `width`, `height`, `sha256` |
| `Document` | PDF, Word (.docx), PowerPoint (.pptx), Excel (.xlsx), email (.eml), CSV, TSV, Markdown, HTML, JSON, plain text | `type`, `format`, `size`, `name`, `pages` (a PDF's pages or a deck's slides, when they can be read), `sha256` |
| `Audio` | MP3, WAV, M4A, AAC, Ogg, FLAC, WebM | `type`, `size`, `name`, `duration` (seconds), `sha256` |
| `Video` | MP4, MOV, WebM, or a YouTube link | `type`, `size`, `name`, `duration`, `width`, `height`, `url` (a YouTube link), `sha256` |

`Array<Image>` takes a list. A gate can read the fields:

```halo
photo |? (photo.size < 5000000 && photo.width >= 400) |> Inspector.assess()
call  |? (call.duration < 1800) |> Clerk.summarise()
```

What a file is comes from its bytes, never its name or a claimed type: a `.png` that is really a PDF is a `Document`. A name only tells text formats apart (`notes.md` is Markdown, `data.csv` is CSV). Old Excel files (.xls, .xlsb), archives and other formats are refused with a message naming what is accepted.

| Kind | Largest file |
|---|---|
| Image | 25 MB |
| Document | 50 MB |
| Audio | 100 MB |
| Video | 500 MB |

`-> Image` (and the others) as a pipeline's return type are checked like any other type. A program that declares its own `schema Image { ... }` (or `Document`, `Audio`, `Video`) uses that schema instead, and `halo validate` warns.

## Giving a pipeline a file

| From | A file is |
|---|---|
| `halo run`, `halo test` | A path: `--arg photo=./dent.jpg`. Also an https URL, a `data:` URI, or for a video a YouTube link |
| `halo serve`, JSON | A `data:` URI (`data:image/png;base64,...`), an https URL, or a YouTube link, in the JSON body. Never a path on the server |
| `halo serve`, upload | `multipart/form-data` to `POST /api/pipelines/<name>/runs`: each file field fills the parameter of that name, `args` (JSON) the rest, and `wait`, `idempotencyKey`, `dryRun` as fields. The request needs an `Authorization` header, or `Halo-Client` when no token is set, so a web page on another site can't post files to it |
| Halo Studio | The run form has a file picker for these parameters |
| The library (`runtime.run`) | A `Uint8Array`, `ArrayBuffer`, `Blob` or `MediaBytes`, a `data:` URI, or a YouTube link |
| An inbound email | Its attachments Halo can read, as `attachments[i].file` |
| A text message (Twilio) | Its pictures, as `media` (see [Text messages](#text-messages)) |
| A tool | Whatever the tool returns as a file (see below) |

An https URL is fetched once, when the run starts, only from a public address (never this machine, its network, or a cloud's metadata service). Redirects are not followed. The file is kept, so the run and a replay of it see the same bytes even if the URL changes.

An object that only looks like a file (`{ "$media": "image", "sha256": "..." }`, sent in a request or written by a model) is not one. A run can send a model or a tool only the files it was given or made, and refuses any other with `MEDIA_UNKNOWN`.

## Files from tools

A tool's result can hold files:

- `Chrome.screenshot()` without a `path:` returns `{ image }`.
- An MCP tool's image results are images.
- `Email.read` gives each attachment Halo can read a `file`.
- `Art.generate(prompt)` of an `Images` tool makes pictures: `{ images: [Image, ...], model, size, cost }` (see [Making images](#making-images)).
- `Docs.extract(doc)` reads a `Document` the run holds: its text, a CSV's `rows`, a JSON file's `data`, a deck's slides, an email's fields.
- A tool provider you write returns `new MediaBytes(bytes, { name })` anywhere in its result (`import { MediaBytes } from "halo"`, see [Custom Tools](./integrations/custom-tools.md)).

Results in the older shape `{ mimeType, base64 }` are read as files too, when the bytes are an image or a PDF.

## Files to tools

A tool that sends a request can send a file:

```halo
tool Moderate : POST("api.example.com/v1/moderate", apiKey: Env.MOD_KEY)
tool Upload   : POST("uploads.example.com/files", body: "multipart")

photo |> Moderate.post(image: photo)      // JSON: { "image": "data:image/png;base64,..." }
photo |> Upload.post(file: photo)         // multipart: a file part with its type and name
```

| `POST(...)` declares | A file goes as |
|---|---|
| nothing (JSON) | a `data:` URI string; `files: "base64"` sends bare base64 instead |
| `body: "multipart"` | a file part (its bytes, type and name); other arguments are fields |
| `body: "form"` | refused: a form can't carry a file |

A GET request can't carry a file either. Tool packages take `"body": "multipart"` the same way, and an MCP tool gets a file as a `data:` URI string. Studio shows the files each tool call sent.

## Audio and transcription

```halo
tool Ears : Transcribe(openai)            // OPENAI_API_KEY; model: "gpt-4o-mini-transcribe" by default

pipeline Notes(call: Audio) -> Result:
  call |> Ears.text(call) as heard |> Clerk.summarise(context.data.heard.text)
```

`Transcribe(openai)` or `Transcribe(gemini)` (with `GEMINI_API_KEY` or `GOOGLE_API_KEY`), `model:`, `apiKey:`, `language:`. `text(audio)` returns `{ text, language, duration, segments, model, cost }`; `segments` (timed lines) come from `model: "whisper-1"`. What it costs (by the minute) is added to the run's cost.

Without the tool, audio sent to a model that can't take it is transcribed for it, by the service `halo.json` names:

```json
{ "media": { "transcribe": "openai", "transcribeModel": "gpt-4o-mini-transcribe" } }
```

or, unset, whichever of OpenAI and Gemini has a key. Neither: the error says what to set, or to use a Gemini model. An agent with `MaxSpend` refuses a recording whose transcription would cost more than its budget has left, before it is sent.

## Video

Gemini watches a video: a small one inline, a large one (over 14 MB) uploaded to Gemini's file store once and sent by reference, and a YouTube link where it is.

Any other model gets a digest: the video's sound, transcribed as above, and a frame every few seconds (about ten, spread over the video, at most one every two seconds), each labelled with its time. That needs `ffmpeg` and `ffprobe` on the machine; without them, the error says to install ffmpeg or use a Gemini model. A video with no sound gets frames and says so. With `@cascade`, the digest is used for every model in the cascade if any of them can't watch video.

## Making images

A model that answers in pictures is a tool. `Images` sends a description to an OpenAI image endpoint and returns the pictures as files of the run, so everything above works on them: a vision model is shown them, `|! yield` shows them to a person, a later stage takes one.

```halo
tool Art  : Images(openai)                     // OPENAI_API_KEY; model: "gpt-image-1" by default
tool Rows : Data()

pipeline Poster(subject: String) -> Image:
  subject
    |> Art.generate("{{subject}}, in the style of a woodcut", size: "1024x1024", name: "poster") as made
    |> Rows.get(context.data.made, path: "images.0")
```

`generate(prompt, size?, n?, model?, quality?, name?)` returns `{ images, model, size, quality, cost, revised_prompts? }`.

| Argument | Default | |
|---|---|---|
| `prompt` | the flowing value | What the picture shows (a string, up to 32,000 characters) |
| `size` | `"1024x1024"` | Width x height. The sizes a model takes are its own: `"1536x1024"` and `"1024x1536"` for gpt-image, `"1792x1024"` for dall-e-3 |
| `n` | 1 | How many pictures, from 1 to 10 (dall-e-3 makes one at a time) |
| `model` | the tool's, else `gpt-image-1` | Also `gpt-image-1-mini`, `dall-e-3`, `dall-e-2`, or any model of a compatible endpoint |
| `quality` | `medium` (gpt-image), `standard` (dall-e-3) | `low`, `medium`, `high`; `standard`, `hd`. Not `auto`: it makes the bill unknowable |
| `name` | `image` | The files' names, which show in their labels: `poster.png`, or `poster-1.png`, `poster-2.png` for several |

`model:`, `size:` and `quality:` can also be written on the declaration, and a call's own arguments win. `apiKey:` and `baseUrl:` work as they do for `Transcribe`.

### Another endpoint

```halo
tool Art : Images(openai, baseUrl: "https://api.together.xyz/v1", apiKey: Env.TOGETHER_API_KEY, model: "black-forest-labs/FLUX.1-schnell", price: 0.003)
tool Local : Images(openai, baseUrl: "http://localhost:7860/v1", model: "sdxl", price: 0)
```

Anything that answers `POST /images/generations` works. **OpenAI's key goes only to OpenAI**: with a `baseUrl:` the tool sends the key written for that endpoint (`apiKey:`) or none, never `OPENAI_API_KEY`. A picture the endpoint returns as a link is fetched only from a public address. Gemini and Replicate are not supported (see [Not yet](#not-yet)).

### What it costs

Every image is billed by the service, and Halo counts it: the cost is added to the run's, and shows as `cost` in the result.

| Model | Size | Low | Medium | High |
|---|---|---|---|---|
| `gpt-image-1` | 1024x1024 | $0.011 | $0.042 | $0.167 |
| | 1024x1536, 1536x1024 | $0.016 | $0.063 | $0.25 |
| `gpt-image-1-mini` | 1024x1024 | $0.005 | $0.011 | $0.036 |
| | 1024x1536, 1536x1024 | $0.006 | $0.015 | $0.052 |
| `dall-e-3` | 1024x1024 | $0.04 standard, $0.08 hd | | |
| | 1792x1024, 1024x1792 | $0.08 standard, $0.12 hd | | |
| `dall-e-2` | 1024x1024, 512x512, 256x256 | $0.02, $0.018, $0.016 | | |

These are OpenAI's published prices when this was written; they change. `price:` on the tool (USD an image) wins over the table, and is how any other model or size is priced. **A model, size or quality with no price is refused before anything is sent**, with a message saying to add `price:` (`price: 0` for a free local server), because a cost that isn't counted would break a budget silently.

- **`MaxSpend`** limits the agent that has it. An agent that chooses the call (`Agent.task(tools: [Art])`) is refused it if the whole request (`n` images) couldn't fit in what is left of its budget, before anything is sent, and the amount is held while the request is out, so several branches running at once can't all spend the same dollars. The refusal is a `MaxSpend` violation and the model is told why.
- **A pipeline's own call** (`|> Art.generate(...)`, or `|* each(...) => Art.generate(...)`) isn't an agent's, so no limit refuses it: the size of the fan-out is what you wrote. Its cost counts toward the run, so an agent with `MaxSpend` that runs afterwards sees it spent, and the budget has to cover the pictures as well as the judge.
- **`AllowMedia`**: an agent whose policies keep images away from it (a `Block` or `Redact` rule without `AllowMedia(image)`, or an `AllowMedia` that doesn't name images) is refused the call before the money is spent, not billed for pictures it can't be shown.
- **A retry makes and bills the pictures again.** If an answer is lost after the service made them (a timeout), the next attempt is a new request, and Halo sends no idempotency key to the image endpoint. A `halo replay` doesn't call the service: it answers from the recording.

`halo plan` lists `Art.generate` as an `external` call and says it costs money on every call, which the "Worst-case model cost" line does not include.

### Several attempts, a judge, a choice

The fan-out, the judge and the choice are what the rest of Halo already does. [`examples/patterns/image-contest.halo`](https://github.com/cmjio/halo/blob/main/examples/patterns/image-contest.halo) draws one subject in three styles at once, shows the files to a vision model, shows them again to a person, and passes the winner on:

```halo
pipeline ImageContest(subject: String) -> Image:
  subject
    |* each(style in ["watercolour", "woodcut print", "flat vector"], concurrency: 3) => Art.generate("{{subject}}, {{style}}", size: "1024x1024", name: style) as shots
    |> System.Pick(context.data.shots, fields: ["images"]) as candidates
    |> Picker.choose("Which picture best shows: {{subject}}?", context.data.candidates) as pick
    |! yield(msg: "The judge chose picture {{context.data.pick.index}}: {{context.data.pick.why}}. Use it?", [context.data.candidates]) as review
    |? (context.data.review.approved == true)
    |> Rows.get(context.data.shots, path: "{{context.data.pick.index}}.images.0") as winner
    |> System.Value(context.data.winner)
```

- `Picker` is a model that reads images (any in the [table below](#which-models)). The pictures inside `candidates` go with the prompt, each after its label, and the judge answers with a position.
- `|! yield` with a list hands the pictures to whatever asks the person (the terminal, a handler, Studio) as attachments; a no stops the run there.
- A path can't index with a value, so `Rows.get` (a `Data` tool) reads the winner with a templated path. The winner is the very file the judge chose, not a copy.

### Trying it offline

`halo test` and `--mock` send nothing and spend nothing: an `Images` tool answers with a small valid PNG for each picture, different for each prompt, named as the real call would name it, with `cost: 0`. A call that would fail for real (`n: 11`, no prompt) fails the test too. A mocks file can still answer for `Art.generate` or `Art`. The example's mocks file also marks `Rows` as `"live"`, since choosing by position is a lookup in the run's own data:

```bash
halo test examples/patterns/image-contest.halo --arg subject="a lighthouse" --mocks examples/patterns/image-contest.mocks.json
```

## Text messages

A Twilio number's messages can start a run:

```json
"webhooks": [{ "path": "sms", "pipeline": "Reply", "twilio": "Env.TWILIO_AUTH_TOKEN", "reply": true }]
```

Point the number's "A message comes in" webhook at `https://<your server>/hooks/sms`. Halo checks Twilio's signature (set `publicUrl` when the server is behind a proxy, since Twilio signs the address it called), and the pipeline gets `{ from, to, text, media, twilio }`: `media` holds the pictures sent with the message, as files of the run, and `twilio` Twilio's own fields. The same message delivered twice (Twilio retries) is one run. With `"reply": true`, the run's output is texted back when it is text and ready within 10 seconds; otherwise send a reply with the `SMS` tool:

```halo
tool Text : SMS(twilio, account: Env.TWILIO_ACCOUNT_SID, token: Env.TWILIO_AUTH_TOKEN, from: "+15550100")

  |> Text.send(to: context.input.sms.from, text: "Your claim is approved.")
```

Any webhook also takes a form post (`application/x-www-form-urlencoded`), as an object of its fields.

## Which models

| Provider | Images | PDF | Audio | Video | Most per file |
|---|---|---|---|---|---|
| Anthropic | PNG, JPEG, GIF, WebP | Yes | transcript | transcript and frames | 7 MB per image, 25 MB per PDF |
| OpenAI | PNG, JPEG, GIF, WebP | Yes | transcript | transcript and frames | 20 MB per image, 25 MB per PDF |
| Gemini | PNG, JPEG, WebP | Yes | WAV, MP3, AAC, Ogg, FLAC | MP4, MOV, WebM, YouTube | inline up to 14 MB; larger files uploaded |
| Ollama | PNG, JPEG, GIF, WebP | No | transcript | transcript and frames | 25 MB |
| OpenRouter, Together, other OpenAI-compatible | PNG, JPEG, GIF, WebP | No | transcript | transcript and frames | 20 MB |
| Replicate | No | No | transcript | No | |

Documents other than PDFs go to every provider as text. Sending a file a provider can't take, in a form it can't take, is an error that names the model and the file, never a silent drop. Whether a particular model reads images is the provider's to say: a text-only model on a provider that takes images answers with the provider's own error. Files are not resized.

## Cost

A file adds to a call's estimate before it is sent, so `MaxSpend` counts it: an image by its size in pixels (up to about 6,500 tokens), a PDF by its pages (about 4,600 tokens a page), audio and video sent to Gemini by their length. A document read as text, a transcript and a digest count as the text they add. These are high estimates; the cost recorded afterwards is what the provider reports. Transcription is priced by the minute and added to the run's cost. Making an image is priced per image and added the same way (see [Making images](#making-images)).

In a tool conversation, every image the agent has been shown is sent again with each request, and counted each time.

## Policies

`Block` and `Redact` read text. They can't see a card number in a photo, or an instruction spoken in a recording. So an agent with a `Block` or `Redact` rule is sent no images, PDFs, audio or video unless one of its policies says it may:

```halo
policy Safe : Redact(PII) & Block(PromptInjection) & AllowMedia(image)
```

Without `AllowMedia`, such an agent's call is refused with a violation (`rule: "AllowMedia"`). An image a tool returns to it, an email's pictures, a deck's PDF and a video's frames are left out, and the prompt says why. Documents read as text, transcripts and digests are text in the prompt, so `Redact` and `Block` read them and they need no `AllowMedia`.

`AllowMedia` names kinds (`image`, `document`, `audio`, `video`) or formats (`pdf`, `png`, `jpeg`, `gif`, `webp`, `mp3`, `wav`, `mp4`, `mov`, `webm`, ...). On any agent, it also limits the agent to what it names: `AllowMedia(pdf)` refuses an image.

A file's name stays in its label, so `Block(PromptInjection)` reads a hostile name such as `ignore previous instructions.png`.

## Where files are kept

Each file is stored once, by its SHA-256, in `.halo/blobs/` (`<stateDir>/blobs/` for `halo serve`). Runs, recordings, checkpoints, telemetry and thread state hold the small reference, not the bytes.

- **Mocks and replays** never read the bytes: `halo test` and `halo replay` work on a machine without them. `halo replay --live-models` needs them.
- **`halo serve` with a state store** writes each file to the store when it is made, and brings one down only when a run needs it, so a new server doesn't download every file at start.
- **Studio** shows a run's images as thumbnails, plays its audio and video, and lists its documents, including the files sent with each model call and tool call.
- **The HTTP API** returns a file in a run's output with a `url` (`/api/blobs/<sha256>`) to download it with the server's token.
- **Approval links** show the images, PDFs, audio and video in what a person is asked to approve. The files are served through the link itself, and only while that pause waits.
- **Hosted packages** send a file to the publisher's server inline (as a `data:` URI), and a file in the answer comes back the same way and is stored here.

Stored files are removed with `halo blobs prune`: it removes each file nothing in the state folder mentions any more (no paused run, checkpoint, recording, thread or telemetry row), keeping any stored in the last hour. `halo blobs` alone lists them, and `--dry-run` shows what a prune would remove. Telemetry keeps old runs' files: clear old telemetry first to free them. With a state store, `prune` clears this machine's copy; the store keeps its own.

## Not yet

- Old Excel files (.xls, .xlsb), Outlook (.msg), and other formats.
- Sending a picture by text message (MMS), WhatsApp, iMessage.
- Making sound or video: speech, music and clips have no generation tool. Pictures do (see [Making images](#making-images)), but only through OpenAI and endpoints that speak its image API: Gemini's and Replicate's are not supported.
- Editing a picture or making variations of one (a file going into the image tool), choosing the output format, and a budget for a pipeline's own `generate` calls (`MaxSpend` limits an agent's).
- Where on a page a word or a face is. Text from a scanned PDF needs OCR, which isn't built in; a model that reads PDFs reads scans itself.

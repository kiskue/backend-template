# Documents as slides

Shows PDF and PowerPoint files as images, so people can look at them without downloading anything. The Doc Render API makes the images. Its address goes into `DOC_RENDER_BASE_URL`. It is optional: without its settings everything else works, and documents can still be downloaded.

## How it goes

1. Somebody uploads a document. The request only saves it, so it is quick.
2. The worker gives Doc Render a link to the file. That link works for 10 to 15 minutes.
3. Doc Render downloads the file and makes one image for each page. The worker saves the ID of that conversion, never the links to the images, because those expire.
4. The person who uploaded it gets the message `slides.changed`, so the app can show the slides.
5. Whoever opens the document gets links that work for at least an hour.

| What happens | What the template does |
|---|---|
| A large file takes minutes | The worker looks again after 3, 6, 9 seconds and so on, and at once when Doc Render calls the webhook |
| Nobody opened the document for a day | Doc Render has deleted the images. The next visitor starts the conversion again, and sees the slides a little later |
| Twenty people open it at the same moment | Doc Render is asked once. The links are then kept for 5 hours |
| The document gets a new file | That is a new file here too, so it gets its own slides |
| The file has a password, is damaged, or has over 300 pages | The status is `failed`, with the reason. It isn't sent again until somebody uploads a file again |
| Doc Render is down or refuses our key | Documents wait, with growing pauses. `ALERT_EMAIL` gets an email, and everything goes on by itself once it works again |
| Hundreds of documents arrive at once | At most 3 are sent at the same time, so emails and other jobs are not held up |

## Switching it on

1. Ask the person who runs Doc Render for an API key and a webhook secret. Use another key for each environment: every key may only make 60 calls a minute.
2. Set `DOC_RENDER_BASE_URL`, `DOC_RENDER_API_KEY` and `DOC_RENDER_WEBHOOK_SECRET` in the settings of the server. The key belongs there only, never in a website or an app.
3. Doc Render must be able to reach `PUBLIC_URL`, because it downloads the files from there.
4. If your website has a Content Security Policy, allow the address of Doc Render in `img-src`.

Documents from before that day get their slides when somebody opens them.

**On your own PC** it can't work with `PUBLIC_URL=http://localhost:4000`, because Doc Render can't reach your PC and refuses such addresses. Leave it off, or use a tunnel and put its address in `PUBLIC_URL`.

## Showing slides

`GET /documents/:id/slides` answers with:

```json
{
  "status": "ready",
  "slides": [{ "index": 1, "url": "https://…" }, { "index": 2, "url": "https://…" }],
  "pdfUrl": "https://…",
  "expiresAt": "2026-12-16T18:00:00.000Z",
  "problem": null
}
```

| `status` | Show |
|---|---|
| `waiting` | "Getting your slides ready". Ask again after `slides.changed`, and every 5 seconds in case that message got lost |
| `ready` | The images, or the PDF from `pdfUrl` |
| `failed` | The text in `problem.message`, and a way to upload another file |
| `off` | Only the download link. This server doesn't make slides |

Ask again after `expiresAt`. Never store the links.

## Slides for your own tables

Documents are the sample. Any record with a PDF or PowerPoint file can do the same with one more line after `files.set`, and one method:

```ts
await this.files.set(tx, lesson, 'handoutId', file);
await tx.save(lesson);
if (file) await this.slides.prepare(tx, lesson.handoutId, userId); // userId gets the message `slides.changed`
```

```ts
async slidesOf(userId: string, id: string): Promise<Slides> {
  return this.slides.of((await this.get(userId, id)).handoutId); // first check that this person may see it
}
```

Use `slidesSchema` as the response of the route.

## When it does not work

The email "Documents can not be turned into slides" has the reason:

| Reason | What to do |
|---|---|
| `UNAUTHORIZED`, `FORBIDDEN` | The API key is wrong or was switched off |
| `HOST_NOT_ALLOWED`, `INVALID_URL` | `PUBLIC_URL` is not an address on the internet |
| `DOWNLOAD_FAILED` | Doc Render can't reach `PUBLIC_URL`. Look at the firewall and the certificate |
| `INSUFFICIENT_STORAGE`, `HTTP 502`, "fetch failed", "timeout" | Doc Render itself has a problem. Tell the person who runs it |

When "Webhooks from doc-render are refused" arrives, the webhook secret is wrong. Slides still work, only a few seconds later.

## Good to know

- Doc Render gets the whole file. Check that this is allowed for what people upload, and add it to your list of suppliers (ISO 27001, A 5.19 to 5.23).
- A link to an image works for everybody who has it, for at most 6 hours. This server only gives links to people who may see the document.
- When a document is deleted here, its images disappear at Doc Render a day after somebody last opened them.

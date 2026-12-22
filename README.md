# GTasks

A small, installable web app (PWA) for Google Tasks, for Windows and Android.
Plain HTML, CSS and JavaScript: no dependencies, no build step, no server of its own.

- Today, Upcoming, All tasks, and each of your lists
- Subtasks, notes, due dates, drag to reorder, move between lists, search, undo
- Opens and works offline; changes are queued and sent when you reconnect
- On Android, share text or a link to GTasks to make a task

Your tasks travel directly between your device and Google. A copy is kept in the
browser's storage on each device until you sign out.

## Try it now

```
npm start
```

Open <http://localhost:48730/?demo> for sample tasks (Node 16 or later).

## Set up Google sign-in (once)

Google requires every app to have its own client ID.

1. In the [Google Cloud console](https://console.cloud.google.com/), create a project.
2. Enable the [Google Tasks API](https://console.cloud.google.com/apis/library/tasks.googleapis.com) for it.
3. Open **Google Auth Platform** and fill in the app name and your email. Choose the
   **External** audience, then add your own address under **Test users**.
4. Under **Clients**, create a client of type **Web application**. Under
   **Authorized redirect URIs**, add these exactly, including the final slash:
   - `http://localhost:48730/`, only if you want to sign in on a local copy
   - the address where you will host the app, for example `https://YOU.github.io/gtasks/`
5. Copy the client ID into `app/js/config.js`. It is not a secret. The app does not use
   the client secret, so never put that in the project.

Google will warn that the app is unverified. That is expected for a personal app:
choose **Advanced**, then continue. Leave the Google Tasks permission ticked.

While the app is in **Testing** mode, Google drops your approval after 7 days. Once it all
works, click **Publish app** on the **Audience** page to avoid approving it every week.

## Put it online

Android needs an `https://` address to install the app. Any static host works; serve
the `app` folder. For GitHub Pages, a workflow is included:

1. Push this project to a GitHub repository, on the `main` branch.
2. In the repository, go to **Settings > Pages** and set **Source** to **GitHub Actions**.
3. Run the workflow again if the first run happened before step 2.

On another host, replace `__BUILD__` in `app/sw.js` with a new value on each release.
Installed copies only pick up a new version when that file changes.

## Install

- **Windows:** open the address in Edge or Chrome and use the install icon in the address bar.
- **Android:** open it in Chrome, then menu > **Add to Home screen** > **Install**.

## Shortcuts

| Key | Action |
| --- | --- |
| `N` | New task |
| `/` | Search |
| `Alt` + `Up` / `Down` | Move the focused task |
| `Esc` | Close |

On a phone, press and hold a task to drag it.

## Limits

- **Sign-in lasts an hour at a time.** Without a server, Google gives the app only
  one-hour access. The app renews it when you open or return to it, which can show as a
  brief flash. If Google wants you to confirm, a **Reconnect** button appears. Your
  changes are kept meanwhile.
- **No times, repeats or reminders.** Google's Tasks API exposes only the due day.
  Set those in Google's own app.
- Completed tasks are shown for the last 30 days.

## Security notes

- Every site under the same `https://NAME.github.io` address can read this app's stored
  tasks and token. Keep third-party scripts off the others, or give the app its own address.
- Whoever can push to the repository controls the app: use two-factor authentication.
- Tasks are stored unencrypted in the browser until you sign out.
- To cut off the app everywhere at once, remove it in your
  [Google Account connections](https://myaccount.google.com/connections).

## Code

| Path | Purpose |
| --- | --- |
| `app/js/auth.js` | Google sign-in and token renewal |
| `app/js/api.js` | Google Tasks REST calls |
| `app/js/store.js` | Local state, offline queue, sync |
| `app/js/main.js` | Interface |
| `app/sw.js` | Offline app shell |
| `tests/` | Sync tests against an imitation of the API: `npm test` |

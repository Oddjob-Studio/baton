# Putting it on Firebase

Baton runs on Firebase App Hosting and keeps everything in Firestore. There is
no server to look after, and it stops when nobody is using it.

You need Node 24, Java 21 or later (only for the tests), and the Google Cloud
CLI. Replace `PROJECT` with your project's id throughout.

```bash
npm install -g firebase-tools@latest
firebase login
gcloud auth application-default login
```

## 1. Create the project

In the [Firebase console](https://console.firebase.google.com), add a project
just for this, then upgrade it to the **Blaze** plan. App Hosting requires it.
Set a budget alert of a few dollars while you are there. It emails you; it does
not stop the spending.

## 2. Create the database

```bash
gcloud firestore databases create --project PROJECT --location us-central1
firebase deploy --project PROJECT --only firestore
```

The second command sends the access rules, which shut out everyone but the
server, and the indexes that history needs. The location cannot be changed later.

Keep a week of daily backups:

```bash
gcloud firestore backups schedules create --project PROJECT --database '(default)' --recurrence daily --retention 7d
```

## 3. Create the backend

```bash
firebase apphosting:backends:create --project PROJECT --backend baton --primary-region us-central1 --runtime nodejs24
```

Say no to connecting GitHub if it asks. Then let it use the database:

```bash
gcloud projects add-iam-policy-binding PROJECT --member serviceAccount:firebase-app-hosting-compute@PROJECT.iam.gserviceaccount.com --role roles/datastore.user --condition None
```

## 4. Settle on an address

The sign-in app, Claude and your machines are all told this address, so changing
it later means visiting each.

- **Your own domain:** in the console, App Hosting → baton → Settings → Add
  custom domain, and add the DNS records it shows. The certificate can take a
  few hours.
- **The free one:** `https://baton--PROJECT.us-central1.hosted.app`.

Put it in `apphosting.yaml` as `BATON_PUBLIC_URL`, and the sign-in app's address
as `BATON_AUTH_URL`, both with `https://` and no slash at the end. The sign-in
app has to be running first, with Baton's address in its `src/tools.ts`.

## 5. Deploy

```bash
firebase deploy --project PROJECT --only apphosting:baton
```

`/health` on your address should answer `{"ok":true}`. Updating later is this
same command. Visitors can keep getting the old version for a few minutes after
it says it is done.

## 6. Sign in

Open Baton's address. It sends you to the sign-in app, which is where passkeys
are made; see that app's DEPLOY.md if you have none yet.

## 7. Connect Claude

See "Connecting Claude" and "Setting up a machine" in the [README](README.md).

## 8. Unattended runs

Optional. The sign-in app has to be a version that shares your passkeys' public
halves, so when updating both, **deploy it before Baton**. Repeat the
`--only firestore` command in step 2 as well, for the new index settings. Then
see "Running a task while you are away" in the [README](README.md).

## 9. Publishing the command

The `baton` command is on npm as `@oddjobs/baton`. When it changes, raise the
version in `package.json`, merge, deploy, then push a matching tag:

```bash
git tag v0.3.0 && git push origin v0.3.0
```

GitHub publishes it from there, with no token stored anywhere. npm has to be
told once to trust that, which needs the package to exist already:

1. Sign in with `npm login`, and publish the first version from your own server:
   `npm publish https://your-baton/baton.tgz --access public`.
2. On npmjs.com, open the package's settings and add a trusted publisher: GitHub
   Actions, `Oddjob-Studio`, `baton`, `publish.yml`, no environment. Allow
   **npm publish** as well as staged publishing. The setting lapses if nothing is
   published through it within two days.

## What it costs

Most pages read a handful of documents. Starting up after a quiet spell reads
the whole notebook once, so a notebook of 1,000 tasks and notes costs about
1,000 reads each time. Firestore gives 50,000 reads a day free, so expect
nothing or close to it. A machine left running `baton work` adds about 9,000
reads and 1,500 writes a day, also within what is free.

## Changing the address later

Connect the new domain, and change the address in `BATON_PUBLIC_URL` and in the
sign-in app's `src/tools.ts`. Deploy both. Then reconnect Claude, and on each machine run `baton setup` and `baton link`
again with the new address. Your projects, tasks and notes are unaffected.

## Getting rid of the old server

Nothing is carried over from it. Once this one works:

1. Stop the old runner on every machine.
2. In the Claude apps, remove the old Baton connector.
3. Delete the old server at its host, along with any snapshots, backups and
   reserved addresses, which are billed separately. Remove its DNS record.
4. If you installed the old `managed-settings.json` on a machine, decide whether
   you still want it. It applies to every Claude Code session there.

## When something is wrong

| Symptom | Likely cause |
| - | - |
| It will not start | Read the log: console → App Hosting → baton → Logs |
| `PERMISSION_DENIED` in the log | The role in step 3 is missing |
| `FAILED_PRECONDITION` mentioning an index | Repeat the deploy in step 2, then wait a few minutes |
| "That request did not come from ..." | `BATON_PUBLIC_URL` is not the address in your browser |
| "The sign-in app is not answering" | It is down, or `BATON_AUTH_URL` is wrong |
| The sign-in app shows an error instead of sending you back | Its `src/tools.ts` does not list `BATON_PUBLIC_URL` exactly |
| `baton` says the machine is not recognised | It was removed in Settings; add it again and run `baton setup` |
| Lost a device with a passkey | See "Lost a device" in the sign-in app's DEPLOY.md |

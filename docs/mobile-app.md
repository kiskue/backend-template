# The mobile app: pushes and links

What a project with a mobile app, such as one made from `expo-react-native-template`, has to set up on this server. Each part is optional. Without pushes, messages are still in the app's inbox. Without the links, emails open a web page instead of the app.

| You want to | Read |
|---|---|
| Set it up | This page |
| Send your own messages | [Telling people something](adding-a-feature.md#telling-people-something) |
| Build the app | [Using the API](using-the-api.md#inbox-and-pushes) |

## Pushes

A push goes from this server to Expo, then to Google or Apple, and then to the phone, which shows it even while it is locked. That is why a push only says that something happened. Names and amounts are in the inbox, which the app loads from this server.

1. **Prepare the app's project** as [Expo describes](https://docs.expo.dev/push-notifications/push-notifications-setup/). Android needs a Firebase project, and iPhone a paid Apple Developer account. Go on when a push from [Expo's test page](https://expo.dev/notifications) arrives on your phone.
2. **Make an access token** for each environment at [expo.dev/settings/access-tokens](https://expo.dev/settings/access-tokens). Make it for a robot user with the lowest role, `Viewer`, not for yourself: with the token of an owner or developer, somebody could also release a changed app to everyone's phones. Expo doesn't say which role is needed for sending, so if step 5 fails, try the next higher one.
3. **Turn on enhanced security for push notifications** on the same page. Without it, anyone who finds out a phone's push token can send messages to it in your name.
4. **Put both settings on the server** and run `pm2 restart all`:

   ```
   PUSH_PROVIDER=expo
   EXPO_ACCESS_TOKEN=...
   ```

5. **Try it:** sign in to the app on a phone. Then sign in to the same account on something that it has never used, such as a browser, or `/docs/v1` on staging when you have no website. The phone should show "New sign-in". A second phone with the same version of the app doesn't count as new.

## Links in emails

The links for signing up, invitations and new passwords can open the app. For that, the link, the server and the app must all name the same address, and the server must say which app it belongs to.

**1. Choose the address before the first release.** It is built into the app.

| Your project has | Set | Who answers when the app isn't installed |
|---|---|---|
| Only a mobile app | `WEB_URL` to the same as `PUBLIC_URL`, and leave `WEB_ORIGINS` empty | This server. Its pages say to open the link on the phone that has the app |
| Also a website | `WEB_URL` to the address of the website | Your website. It needs [a page for each link](using-the-api.md#links-in-emails), and a copy of the two files in step 3 under the same names |

**2. Say which apps are yours**, with commas between several:

```
ANDROID_APPS=com.shop.app/14:6D:E9:83:...:44:E5
APPLE_APPS=ABCDE12345.com.shop.app
```

- **Android:** the package name, and the SHA-256 fingerprint of the certificate that signed the app. The Play Store signs apps with a certificate of its own, which the Play Console shows under **App signing**. For builds that you install without the store, add a second entry with the fingerprint that `eas credentials -p android` shows.
- **iPhone:** your Team ID and the bundle ID.

**3. Check it** after `pm2 restart all`:

| Look at | It should show |
|---|---|
| `https://api.example.com/.well-known/assetlinks.json` | Your Android app. It must be reachable from everywhere, without a password or a redirect |
| `adb shell pm get-app-links com.shop.app`, some minutes after installing the app | `api.example.com: verified` |
| `https://app-site-association.cdn-apple.com/a/v1/api.example.com` | Your iPhone app. This is Apple's copy of `/.well-known/apple-app-site-association` on your server, and the one that iPhones use |

Phones look at this when they install or update the app. After a correction, remove the app and install it again. If that doesn't help, wait a few hours, because Google and Apple keep a copy. On phones that already have the app, a change can take a week.

## What the stores ask for

Both stores only accept apps in which people can delete their account. `POST /me/erase` does that.

Google also wants a web page for people who no longer have the app. `SUPPORT_EMAIL=help@example.com` makes one at `/delete-account`. Enter its address in the Play Console, in the **Data safety** form. **Read the page first**, and correct it in `src/api/app-links.routes.ts`. It tells people what you delete and what you keep, so it must be true for your project. Somebody must also answer the emails.

If you take payments, also decide [how long you keep them](payments.md#how-long-payments-are-kept), and write that on the page.

Both stores ask which data you collect. For pushes, this server stores the push token of each phone with the app's version and language. It deletes them in the night after the person signs out there, or after `SESSION_DAYS`.

`STORE_LINKS` takes the addresses of your app in the stores, with commas between them. The pages above then have a button for each.

## When no push arrives

First look whether the message is in the app's inbox. If it isn't, nothing was sent, and the mistake is in the code that calls `notifications.tell()`.

| You see | Do this |
|---|---|
| The email "Pushes to phones are refused" with `UNAUTHORIZED` | `EXPO_ACCESS_TOKEN` is wrong or was deleted. Make a new one |
| The same email with `InvalidCredentials` | Google's or Apple's key in your Expo project is missing or no longer valid. Run `eas credentials` in the app's project |
| The same email with `MismatchSenderId` | The app was built with the `google-services.json` of another Firebase project than the key in Expo |
| The same email with `UNREADABLE_ANSWER` | Something other than Expo answered, such as a proxy, or Expo changed its answers. Look for a newer version of `expo-client.ts` in the template |
| The same email with another code | Nobody in a group of phones got the push, all for this reason. Look the code up at [Expo](https://docs.expo.dev/push-notifications/sending-notifications/) |
| Nobody gets one, and there is no such email | Is `PUSH_PROVIDER` set to `expo`? Does the worker run (`pm2 status`)? Does `pm2 logs` say "Job failed, it will run again" with `push.send`? |
| iPhones get them and Android phones don't | The app must create the channels `orders`, `security` and `general` before it registers. Android hides a push for a channel that it doesn't know |
| One person gets none | They are signed out, switched this kind off, or have read the message already. Or the phone was off for more than 3 days, or doesn't allow this app to show notifications. `pm2 logs` may also say "A push was not delivered" with a code |

**After a correction, send yourself a push.** The email comes only once a day for each reason, so no second email doesn't mean that it works. And only after 15 minutes does this server ask Expo what Google and Apple did with a push, so the emails about their keys come that much later.

While Expo is down or refuses the access token, pushes wait and are tried again for about seven hours. They then go to whoever still wants them. After that they are failed jobs: `node dist/cli/jobs.js` lists them, and `--retry <id>` sends one again. (`--retry all` also runs every other failed job, such as old emails.) Pushes that Google or Apple refused are not sent again, but the messages are still in the inbox.

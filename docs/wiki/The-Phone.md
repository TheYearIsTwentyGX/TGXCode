# The phone

The point of TGXCode is keeping an eye on sessions you aren't sitting in front of. The phone
takes that past the desk. You can see what's running, answer what's waiting, and send a
message from anywhere.

## The Android app

The phone client is a **native Android app**, kept in a separate repository. It's a client
of the same bridge as the desktop window, using the API in
[`docs/api.md`](https://github.com/TheYearIsTwentyGX/TGXCode/blob/main/docs/api.md). There's
no mobile web page.

**What it can do:**
- watch sessions and the live board;
- send messages;
- answer permissions, plans and questions;
- attach a file of up to 10 MB;
- stop a turn;
- start an ordinary session.

**What it deliberately can't do:**
- open a terminal;
- shut the bridge down;
- stop a dev server;
- start anything in `bypassPermissions`;
- approve sudo, unless you link it from the computer and allow that separately. It never
  sends your password, either way.

The bridge itself refuses these to any remote caller, so a stolen phone can't reach past the
app into your machine.

## Pairing

Open **Settings → Connect a phone** on the desktop. Either copy the pairing link into the app,
or press **Show QR** and scan it. The link carries the bridge's token. The app keeps the token
and sends it with every request.

**Gotcha:** the link is a credential. Don't paste it anywhere public.

## Push notifications

**Settings → Push** sends a notification to your phone when something wants you, with no
Firebase involved. There are two kinds of endpoint:

- **An ntfy topic**, either `https://ntfy.sh/<a long random name>` or a topic on your own
  ntfy server. Subscribe to the same topic in the ntfy app, on Android or iPhone, and that's
  the whole setup.
- **UnifiedPush.** The Android app registers its own endpoint when it pairs, and the
  endpoint appears in the list under the phone's name.

**Test** sends one straight away.

**Asks wait for you.** Without push, an ask raised while no window or phone is connected is
denied at once. With an endpoint registered, the ask is **held for ten minutes**, by default,
while the push goes out.

Gotchas:
- **A push says as little as possible.** By default it's "Approval waiting" and which
  session. *With titles* and *With a summary* say more. Transcript text is never sent.
- **Anyone who knows an ntfy.sh topic's name can read it.** Use a long random name, or your
  own server. UnifiedPush messages to the Android app are encrypted to the phone.
- **There are no Allow or Deny buttons in a push**, because a button would have to carry a
  credential through the push service. Tap the push and answer in the app.
- **A notification you asked an agent for is the loud one.** It arrives at the highest
  priority, even with the other kinds switched off, and the Android app shows it in its own
  *Requested notifications* channel, which you can tune in Android's settings.

## Reaching the bridge from outside

**The bridge only ever listens on `127.0.0.1`.** To reach it from a phone away from the desk,
put something in front of it that dials out:

- **`tailscale serve`.** Only your own devices can reach the bridge, at the cost of the
  Tailscale app on the phone. Free, no port forwarding. `serve`, never `funnel`: `funnel`
  would put the bridge on the public internet.
- **A named Cloudflare Tunnel**, ideally with Cloudflare Access in front of it. The phone
  gets an ordinary HTTPS address and needs nothing installed.

Binding your LAN directly is possible, but it takes two deliberate environment variables and
isn't recommended.

## Go deeper

- [On a phone](https://github.com/TheYearIsTwentyGX/TGXCode/blob/main/docs/manual.md#on-a-phone)
- [Push to a phone](https://github.com/TheYearIsTwentyGX/TGXCode/blob/main/docs/manual.md#push-to-a-phone)
- [`docs/remote.md`](https://github.com/TheYearIsTwentyGX/TGXCode/blob/main/docs/remote.md), the runbook:
  [`tailscale serve`](https://github.com/TheYearIsTwentyGX/TGXCode/blob/main/docs/remote.md#the-alternative-tailscale-serve),
  [the Cloudflare Tunnel](https://github.com/TheYearIsTwentyGX/TGXCode/blob/main/docs/remote.md#what-runs-here-a-named-cloudflare-tunnel),
  [what a phone can and cannot do](https://github.com/TheYearIsTwentyGX/TGXCode/blob/main/docs/remote.md#what-a-phone-can-and-cannot-do),
  and [if something is wrong](https://github.com/TheYearIsTwentyGX/TGXCode/blob/main/docs/remote.md#if-something-is-wrong)
- [Pairing a device](https://github.com/TheYearIsTwentyGX/TGXCode/blob/main/docs/api.md#pairing-a-device) in the API

# Bluetooth mesh

EdgeCoder devices can find each other over Bluetooth Low Energy (BLE) and pass AI work to a nearby device when the internet, or the EdgeCoder coordinator, can't be reached. This page explains what the feature is for, how it works, what it shares, what it costs your battery, how the work is paid for, and what is built today and what isn't.

## Why it exists

Normally every job goes through an EdgeCoder coordinator over the internet. That fails when a device is offline: on a plane, in a basement, at a site with no signal, or when the coordinator is down. Bluetooth mesh is the **last-resort path** for that case: a device that can't reach the coordinator can ask a nearby EdgeCoder device to run a model prompt, get the answer back over Bluetooth, and settle the payment later, when one of them is back online.

The internet path is always preferred. Bluetooth is used only when the coordinator can't be reached.

## How it works, step by step

1. **Advertising.** While Bluetooth mesh is on, the device advertises an EdgeCoder Bluetooth service with a short name (`EC-` plus the first 8 characters of its agent ID). Nearby EdgeCoder devices can read its agent ID, the model it runs and basic capacity: memory, current load, battery level and device type.
2. **Scanning.** A device that has lost the coordinator scans for that service. Devices not seen for 60 seconds are dropped from its list.
3. **Choosing a peer.** It ranks nearby devices by model size, load, battery (phones on low battery are avoided), signal strength and past failures, and tries up to three.
4. **Sending the request.** It connects and writes the request: a request ID, its own agent ID, the prompt text and a signature. Requests between Macs also carry a proof made with a shared mesh token (see Security).
5. **Admission.** The receiving device checks the request before running anything (see Security) and refuses it if a check fails.
6. **Running it.** The receiving device runs the prompt on **its local model only**. No code is executed for a Bluetooth request: Bluetooth carries model prompts, not code jobs.
7. **Returning the answer.** The output comes back over Bluetooth, split into chunks, with the CPU time the work took. Requests time out after 90 seconds.
8. **Signing the payment.** Both devices sign a small credit record for the work (see "How it's paid"). Each device keeps the signed record in a local offline ledger.
9. **Settling later.** When either device is back online, it sends its signed records to the coordinator, which checks them and moves the credits between the two accounts.

## What goes over Bluetooth, and what doesn't

**Shared with nearby devices**

- Your device's agent ID and EdgeCoder Bluetooth name, the model it runs and its size, memory, load, battery level and device type.
- On a Mac with a mesh token configured: a one-way hash of the token (never the token itself).
- When you send work: **the full prompt text**. When you run work: **the full output**.
- For payment: both agent IDs, the payee's account ID, a SHA-256 hash of the prompt (not the prompt), the CPU time, the credits and both signatures.

**Not shared**

- The mesh token itself, your private keys or passwords.
- Your balance, wallet, payout destination or payment details.
- Files, repositories or code to run. Only the prompt text is sent, though a prompt can contain code you pasted into it.

## Security and privacy

- **Plain Bluetooth requests are not encrypted.** Devices don't pair, and a plain request's prompt and output travel as plain text. Anyone nearby with Bluetooth tools could capture them, and the device that runs your prompt can read it. **Don't send secrets in plain Bluetooth requests.** Sealed requests (below) are encrypted.
- **Sealed requests.** Each device has a seal key, derived from its agent key, and shows its public half when another device reads its Bluetooth identity. When you allow a device in the desktop app, the app saves (pins) that key. Requests to an allowed device are encrypted to the pinned key, so only that device can read the prompt, and the answer comes back encrypted too, so the app knows that device wrote it. A device that shows a different key is skipped, and a plain-text answer is never used.
- **Pairing code.** When you tap Allow, both devices show the same 6-digit code, like Bluetooth pairing, and the other device asks "Allow <name>?". Check the codes match and allow on each device. Each pairing uses fresh random numbers, so a device pretending to be yours can't arrange the same code. A device on an older EdgeCoder version can still be allowed, but without a code.
- **Macs refuse incoming Bluetooth work unless an operator sets a mesh token, or the request is sealed by a device on the Mac's own allowed list.** For a sealed request, the request itself proves the sender holds the key the Mac's user pinned for it. Without a token (the default), a Mac still advertises and can be discovered, but it turns down every other request. With a token (the `MESH_AUTH_TOKEN` setting), a request must carry a proof made with the same token, issued within the last 2 minutes and never seen before, so it can't be replayed. Prompts are limited to 64 KiB, and each sender to 6 requests a minute (30 a minute in total).
- **iPhones and iPads** serve nearby devices only while they are charging (or full on the charger). They accept prompts from any nearby EdgeCoder device; requester authentication is not built there yet. From the next iOS version they also answer sealed requests, as a Mac does: only from a device allowed on the iPhone under Settings → Bluetooth → "Use my nearby devices over Bluetooth when offline" whose pinned key the request proves, at most 6 a minute per device (iOS 1.0.3 and earlier can't, so a Mac skips them rather than send in plain text). The same setting lets the iPhone, when it can't reach the network, send its chat to an allowed nearby device, sealed to that device's pinned key and free. They limit prompts to 16 KiB, run one Bluetooth request at a time, and require at least 5 seconds between requests from the same device. The iOS app doesn't log Bluetooth prompts.
- **Local history.** A Mac keeps Bluetooth prompts and outputs it ran in its local job history, like other jobs.
- **Payment records are signed by both sides.** A device signs only a record that matches the work it actually did, and only once per job. The coordinator verifies both signatures against the devices' registered keys and the accounts they belong to. A payer can't claim more CPU time than the request actually took (on Macs). Each record is capped at 100 credits.

## Battery and performance

- While Bluetooth mesh is on, the device advertises continuously. Advertising uses little power.
- Scanning uses more. A Mac scans only while it can't reach the coordinator and stops when it reconnects. The iOS app scans from start-up, stops once it is back online, and starts again after three failed heartbeats.
- Scanning is continuous while active; there is no duty cycling yet.
- An iPhone serves nearby devices (advertises and runs their prompts) only while it is charging or full. When you unplug it, it stops advertising and refuses new requests at once, with a reply saying so (a prompt already running finishes); when you plug it back in, it resumes. On battery it still scans for nearby devices to send its own requests.
- Running a prompt for someone else uses your CPU or GPU, memory and battery as any job does. Phones on low battery are avoided when choosing a peer.

## How it's paid and settled

- Work over Bluetooth earns **credits for CPU time**: one credit per CPU second, multiplied by the size of the model that ran it (1.0 for 7B parameters or more, 0.7 for 3B or more, 0.5 for 1.5B or more, 0.3 below that).
- The device that asked pays; the device that ran it earns. Both sign the record, so neither can change it alone.
- Records wait in each device's offline ledger until it is back online, then go to the coordinator in signed batches. The coordinator checks them, skips duplicates, and moves the credits from the requester's account to the provider's. A record that can't settle yet (for example, the requester's balance is too low) stays pending and is retried.
- Bluetooth work settles through the same ledger as other EdgeCoder work, with the same Bitcoin settlement and the same test-mode status. See the [Terms of Service](/terms).

## Current status and limits

Bluetooth mesh is an **early feature**. Built today:

- discovery and advertising on macOS (desktop app and agent) and iOS;
- the Mac admission checks (mesh token, replay protection, size and rate limits) and the iOS limits;
- running a prompt for a nearby device and returning the answer in chunks;
- payment records signed by both devices, the offline ledger, and settlement with the coordinator.

Not built yet, or limited:

- **A Mac sends its own work over Bluetooth only for bits.** A bit on Network only whose call can't reach the network, and that this computer can't run either, sends that call sealed to a nearby device you allowed (Settings > General > "Use my nearby devices over Bluetooth when offline", on by default, with no device allowed until you add one). The reply is labelled "Over Bluetooth: <device name>", and the bit's next call tries the network first again. These calls are free: no payment record is made. They carry text only (no tool calls), and a Mac only lists nearby devices while it can't reach the coordinator. Nothing else in the app sends work over Bluetooth yet.
- **iPhones can't yet send work to Macs.** iOS requests don't carry the mesh-token proof, so Macs refuse them. iPhone-to-iPhone works.
- iOS devices don't yet check who is sending a request, and the iOS requester doesn't yet cap the CPU time it signs for.
- No pairing, and plain requests aren't encrypted (sealed requests are). A device's key is trusted when you allow it, so allow a device only when it's yours and nearby.
- macOS and iOS only: no Linux or Windows support.
- A Mac currently advertises its model size as unknown, so it earns at the lowest model-size multiplier (0.3) for Bluetooth work.
- No scan duty cycling, and no separate Bluetooth switch in the iOS app.

## Turning it on or off

- **Desktop app (macOS):** Settings > General > Bluetooth mesh. It is on by default; switching it restarts the agent.
- **Agent without the app:** set `EDGECODER_BLE=0` to turn it off.
- **Accepting work on a Mac:** in addition, an operator must set `MESH_AUTH_TOKEN` on the agent, with the same value on every Mac allowed to send it work. Without it the Mac runs only sealed requests from devices on its own allowed list.
- **Allowed devices (Mac):** Settings > General > "Use my nearby devices over Bluetooth when offline". The setting and the devices you allow, each with its pinned key, are saved in `~/.edgecoder/ble-offline.json` (the `EDGECODER_BLE_OFFLINE_FILE` setting moves it). Remove a device there to stop sending it work and to stop accepting its sealed requests. If an allowed device later shows a different key (for example after EdgeCoder was reinstalled on it), Settings says so and the device is skipped until you remove it and allow it again.
- **iOS:** the phone serves nearby devices over Bluetooth while hosting runs (Settings > Hosting) and the phone is charging, the same rule as network jobs from the coordinator. On battery it neither advertises nor runs Bluetooth requests. To stop Bluetooth altogether, stop hosting in the app, or turn off Bluetooth access for EdgeCoder in iOS Settings > Privacy & Security > Bluetooth.

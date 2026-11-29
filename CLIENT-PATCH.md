# Client patch: the Trade Market rate limit

LE.trade ships only its mod (`le-trade-bridge-<version>.zip`). **LocalExile is not part of it**: players get LocalExile
themselves, and LE.trade changes none of LocalExile's own files (no DLL, no module, no league). LE.trade 0.2.2 needs
LocalExile's development build (`main` from commit `b46345409`, the next release after v0.6.1-beta); v0.6.1-beta is not
supported.

**The mod changes one thing outside its own folder: 5 bytes of `Client\Game.patched.exe`**, the copy of the game client
that LocalExile writes for itself. The client's own `Game.exe` and `Content.ggpk` are never touched.

## Why

The game client limits each kind of Trade Market request itself, with a sliding window (a count cap, a window and a
penalty in milliseconds). When a kind is locked, the client does not send the request at all. It shows "Rate limit
exceeded; Please wait {0} seconds before trying again." (ClientStrings row 8089) and answers the request with error
`0x1bd`. The server never sees those requests, so no server or mod setting can lift the limit. On a local or LAN server
the limit only gets in the way.

## What changes

At `0x1408c1630` (Path of Exile 3.29.3c; the code address is the same in every client build LocalExile allows), the
client function that tells whether a kind of request is locked returns "not locked" at once:

| | Bytes | Instructions |
|---|---|---|
| Original | `48 89 5c 24 10` | `mov qword ptr [rsp + 0x10], rbx` (the function's first instruction) |
| Patched | `32 c0 c3 90 90` | `xor al, al; ret; nop; nop` |

Its only caller, the function that sends a market request (`0x1408c2510`), then always sends it. Nothing else in the
client changes.

## When

- The mod loads with LocalExile's Gateway, which LocalExile.exe starts before the client: the mod writes the 5 bytes
  then. The Gateway log (`logs\live-gateway.log`) says `client rate limit: turned off in Client\Game.patched.exe`, or
  `already off`.
- LocalExile writes `Game.patched.exe` again when your login keys or the client change; the next start patches it again.
- While the client runs, the file is in use: a changed setting takes effect at the next start of LocalExile.
- Other bytes at that address (a client build LocalExile does not allow) are left as they are, and the log says so.

## Turning it off

Mod setting **"Turn off the client's Trade Market rate limit"** (Waypoint, le-trade-bridge; on by default). Off: at the
next start the mod puts the original 5 bytes back. Removing the mod leaves the patched copy in place; delete
`Client\Game.patched.exe` and LocalExile writes a fresh, unpatched one at the next start.

Not changed: the message "You have made too many requests too quickly" (ClientStrings row 2513) comes from a request
state the client reports (`0x13`), not from this limit.

## Former LocalExile patches

LE.trade 0.2.0 and 0.2.1 shipped patched LocalExile DLLs (v0.6.1-beta). Everything they fixed is LocalExile's own on
`main` now, so LE.trade ships no DLLs:

| Patch | Upstream |
|---|---|
| Trade Market framing (`0x01e2`, `0x01e4`, `0x01e6`, `0x01e8`, `0x01ea`) | [LocalExile#1628](https://github.com/LocalExile/LocalExile/pull/1628) |
| "Leave Hideout" in someone else's hideout | [LocalExile#1628](https://github.com/LocalExile/LocalExile/pull/1628) |
| `0x01a2`: Ctrl + click with a price into a merchant tab (framed and handled) | [LocalExile#1643](https://github.com/LocalExile/LocalExile/pull/1643) |

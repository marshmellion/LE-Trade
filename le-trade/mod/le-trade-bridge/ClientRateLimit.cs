using GameServer.Core;
using GameServer.Core.Protocol;

namespace LeTrade.Bridge;

/// <summary>
/// Turns the client's own Trade Market rate limit off, or back on (setting "clientRateLimitOff", PATCHED-DLLS.md).
/// The client limits each kind of market request with a sliding window of its own and, when a kind is locked, never
/// sends the request: it shows "Rate limit exceeded; Please wait {0} seconds" (ClientStrings 8089) and answers it with
/// error 0x1bd. 0x1408c2510 sends a request after asking 0x1408c1630 whether its kind is locked; patched, 0x1408c1630
/// answers "not locked" at once (xor al, al; ret). Only LocalExile's own copy of the client, Client\Game.patched.exe,
/// changes (5 bytes); Game.exe and Content.ggpk are never touched. LocalExile.exe starts the Gateway (and so this mod)
/// before the client, so the file is free then; while the client runs it is in use and the change waits for the next start.
/// LocalExile writes that copy again when the login keys or the client change: the next start patches it again.
/// </summary>
static class ClientRateLimit
{
    /// <summary>3.29.3c; code addresses are the same in every client build LocalExile allows.</summary>
    const long Va = 0x1408c1630;
    // mov qword ptr [rsp + 0x10], rbx -> xor al, al; ret; nop; nop
    static readonly byte[] Original = [0x48, 0x89, 0x5c, 0x24, 0x10];
    static readonly byte[] Patched = [0x32, 0xc0, 0xc3, 0x90, 0x90];

    static string PatchedExe => Path.Combine(ServerConfig.ClientFolder, "Game.patched.exe");

    /// <summary>Puts the patched (off) or the original (on) bytes in place; anything else there is another build's and
    /// stays as it is.</summary>
    public static string Apply(bool off)
    {
        string path = PatchedExe;
        if (!File.Exists(path)) return $"client rate limit: no {path} yet (LocalExile writes it before the client starts)";
        try
        {
            byte[] image = File.ReadAllBytes(path);
            int at = PeImage.FileOffset(image, Va, Original.Length);
            var here = image.AsSpan(at, Original.Length);
            byte[] want = off ? Patched : Original;
            if (here.SequenceEqual(want)) return off ? "client rate limit: already off" : "client rate limit: on (the client's own)";
            if (!here.SequenceEqual(off ? Original : Patched))
                return $"client rate limit: {path} is not the expected 3.29.3c code at 0x{Va:x}, left as it is";
            using (var file = new FileStream(path, FileMode.Open, FileAccess.Write, FileShare.None))
            {
                file.Position = at;
                file.Write(want);
            }
            return off ? $"client rate limit: turned off in {path}" : $"client rate limit: back on in {path}";
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException or ArgumentException)
        {
            return $"client rate limit: {path} not changed now ({e.Message}); the next start does it";
        }
    }
}

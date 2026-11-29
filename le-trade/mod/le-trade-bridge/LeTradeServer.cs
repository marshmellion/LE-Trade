using System.Diagnostics;
using System.Globalization;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text.Json;
using System.Text.Json.Nodes;
using GameServer.Modding;

namespace LeTrade.Bridge;

/// <summary>The settings the player tunes in Waypoint (settings.json, ADR 0007). MarketConsole is a development switch
/// with no declaration: the release never opens the Market console (npm run dev still does).</summary>
sealed record ServerChoices(bool Autostart, int Port, bool OpenBrowser, bool Lan, bool AsyncWindow, bool MarketConsole = false,
    int MaxOffers = 100000, int TickSeconds = 5, int RevalueMinutes = 10, bool FaustusExchange = true, int MarketSize = 4,
    int AltArtOneIn = 3333, int ReflectedOneIn = 1000, int BuggedOneIn = 35000, int FarmerPercent = 30, int CrafterPercent = 100,
    int MarketSpeed = 1, int ReasonMinChaos = 10, string Performance = "normal", int MemoryLimitMb = 0, int HistoryDays = 7,
    bool ClientRateLimitOff = true)
{
    /// <summary>What the Performance profile sets; Custom takes the advanced values as they are.</summary>
    public Tuned Effective => Performance.ToLowerInvariant() switch
    {
        "low" => new Tuned(MaxOffers: 15000, MarketSize: 1, TickSeconds: 10, RevalueMinutes: 30, MemoryLimitMb: 768, HistoryDays: 3),
        "high" => new Tuned(MaxOffers: 100000, MarketSize: 4, TickSeconds: 5, RevalueMinutes: 10, MemoryLimitMb: 0, HistoryDays: 7),
        "custom" => new Tuned(MaxOffers, MarketSize, TickSeconds, RevalueMinutes, MemoryLimitMb, HistoryDays),
        _ => new Tuned(MaxOffers: 40000, MarketSize: 2, TickSeconds: 5, RevalueMinutes: 15, MemoryLimitMb: 0, HistoryDays: 7),
    };

    /// <summary>The performance settings as one value: a running server with other ones is restarted (LeTradeServer.Ensure).</summary>
    public string Tuning
    {
        get
        {
            var t = Effective;
            return FormattableString.Invariant(
                $"{t.MaxOffers}/{t.TickSeconds}/{t.RevalueMinutes}/{t.MarketSize}/{t.MemoryLimitMb}/{t.HistoryDays}/{AltArtOneIn}/{ReflectedOneIn}/{BuggedOneIn}/{FarmerPercent}/{CrafterPercent}/{MarketSpeed}/{ReasonMinChaos}");
        }
    }
}

/// <summary>The values a Performance profile decides.</summary>
sealed record Tuned(int MaxOffers, int MarketSize, int TickSeconds, int RevalueMinutes, int MemoryLimitMb, int HistoryDays);

/// <summary>
/// Starts the LE.trade server that ships in the mod's <c>server/</c> folder with LocalExile's own Node (ADR 0007), so the player
/// needs no shell. It runs while the Gateway runs: a job object ends it with the Gateway, a crash included. A mod reload keeps
/// a running server of the same bundle and settings (<c>data/mods/le-trade-bridge/server.json</c>), so the market does not restart on
/// every build.
/// </summary>
sealed class LeTradeServer
{
    static readonly string Root = Path.Combine("data", "mods", "le-trade-bridge");
    static readonly string StateFile = Path.Combine(Root, "server.json");
    /// <summary>What the server keeps (database, icon mirror, log): LocalExile's place for a mod's data, which an update keeps.</summary>
    static readonly string DataDir = Path.Combine("data", "mods", "le-trade-bridge");

    readonly IModContext _mod;
    readonly ServerChoices _choices;
    readonly string _bundle;

    public LeTradeServer(IModContext mod, ServerChoices choices)
    {
        _mod = mod;
        _choices = choices;
        _bundle = Path.Combine(mod.Folder, "server", "le-trade-server.mjs");
    }

    public int Port => _choices.Port;

    /// <summary>The address a player on this machine opens.</summary>
    public string LocalUrl => $"http://localhost:{_choices.Port}/";

    /// <summary>Starts the server, or keeps the one already running for this bundle and these settings. Only the Gateway
    /// that runs the game calls it (the one loaded.json names).</summary>
    public void Ensure()
    {
        if (!_choices.Autostart)
        {
            StopRecorded("autostart is off");
            return;
        }
        if (!File.Exists(_bundle))
        {
            _mod.Log($"no LE.trade server in {Path.GetDirectoryName(_bundle)}: the mod was built without it (-p:BundleServer=true)");
            return;
        }
        string hash = Hash(_bundle);
        if (Recorded() is { } running)
        {
            if (running.Hash == hash && running.Port == _choices.Port && running.Lan == _choices.Lan && running.Tuning == _choices.Tuning && Alive(running.Pid, running.Started))
            {
                Job.Assign(running.Pid, _mod);
                _mod.Log($"LE.trade server already running (pid {running.Pid}) at {LocalUrl}");
                return;
            }
            StopRecorded("a new build or new settings");
        }
        Start(hash);
    }

    void Start(string hash)
    {
        Directory.CreateDirectory(DataDir);
        string node = NodePath();
        var info = new ProcessStartInfo(node)
        {
            UseShellExecute = false,
            CreateNoWindow = true,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            // Not the mod's folder: a process's working folder cannot be replaced, and a mod build overwrites that one.
            WorkingDirectory = Path.GetFullPath(DataDir),
        };
        var tuned = _choices.Effective;
        // Server memory limit (Performance profile or Custom): Node's heap cap, before the script.
        if (tuned.MemoryLimitMb > 0) info.ArgumentList.Add(FormattableString.Invariant($"--max-old-space-size={tuned.MemoryLimitMb}"));
        info.ArgumentList.Add(_bundle);
        string here = Path.GetFullPath(".");
        info.Environment["LE_BRIDGE"] = "localexile";
        info.Environment["LE_LOCALEXILE_DIR"] = here;
        info.Environment["LE_DB"] = Path.GetFullPath(Path.Combine(DataDir, "le-trade.db"));
        info.Environment["LE_CDN_CACHE"] = Path.GetFullPath(Path.Combine(DataDir, "cdn-cache"));
        info.Environment["PORT"] = _choices.Port.ToString(CultureInfo.InvariantCulture);
        info.Environment["HOST"] = _choices.Lan ? "0.0.0.0" : "127.0.0.1";
        // The Market console: a window of its own showing the market simulation's sales live (le-cli watch).
        info.Environment["LE_MARKET_CONSOLE"] = _choices.MarketConsole ? "1" : "0";
        // Performance settings (server: market.ts LE_MAX_OFFERS, data.ts LE_TICK_SECONDS / LE_REVALUE_MINUTES,
        // history.ts LE_HISTORY_DAYS), from the Performance profile.
        info.Environment["LE_MAX_OFFERS"] = tuned.MaxOffers.ToString(CultureInfo.InvariantCulture);
        // Market size (data.ts LE_STOCK_SCALE): the phases' offers, restock and unique copies times this.
        info.Environment["LE_STOCK_SCALE"] = tuned.MarketSize.ToString(CultureInfo.InvariantCulture);
        info.Environment["LE_TICK_SECONDS"] = tuned.TickSeconds.ToString(CultureInfo.InvariantCulture);
        info.Environment["LE_HISTORY_DAYS"] = tuned.HistoryDays.ToString(CultureInfo.InvariantCulture);
        // Rare finds and who lists (data.ts: specials.json chances, farmers.json share and crafter weights).
        info.Environment["LE_ALTART_ONE_IN"] = _choices.AltArtOneIn.ToString(CultureInfo.InvariantCulture);
        info.Environment["LE_REFLECTED_ONE_IN"] = _choices.ReflectedOneIn.ToString(CultureInfo.InvariantCulture);
        info.Environment["LE_BUGGED_ONE_IN"] = _choices.BuggedOneIn.ToString(CultureInfo.InvariantCulture);
        info.Environment["LE_FARMER_PERCENT"] = _choices.FarmerPercent.ToString(CultureInfo.InvariantCulture);
        info.Environment["LE_CRAFTER_PERCENT"] = _choices.CrafterPercent.ToString(CultureInfo.InvariantCulture);
        // Market time: x real time (0 = stopped); what a listing above this many chaos needs a reason for (0 = never).
        info.Environment["LE_CLOCK_SPEED"] = _choices.MarketSpeed.ToString(CultureInfo.InvariantCulture);
        info.Environment["LE_REASON_MIN_CHAOS"] = _choices.ReasonMinChaos.ToString(CultureInfo.InvariantCulture);
        info.Environment["LE_REVALUE_MINUTES"] = tuned.RevalueMinutes.ToString(CultureInfo.InvariantCulture);
        // The rates liveeconomy publishes to the Gateway (ExchangeRateStore.File); without them LE.trade uses poe.ninja's.
        string rates = Path.GetFullPath(Path.Combine("data", "currency-exchange-rates.json"));
        if (File.Exists(rates)) info.Environment["LE_RATES_FILE"] = rates;

        Process process;
        try { process = Process.Start(info) ?? throw new InvalidOperationException("no process"); }
        catch (Exception e) when (e is System.ComponentModel.Win32Exception or InvalidOperationException)
        {
            _mod.Log($"starting the LE.trade server with {node} failed: {e.Message}");
            return;
        }
        Job.Assign(process.Id, _mod);
        var log = new ServerLog(Path.Combine(DataDir, "server.log"));
        process.OutputDataReceived += (_, e) => log.Write(e.Data);
        process.ErrorDataReceived += (_, e) => log.Write(e.Data);
        process.EnableRaisingEvents = true;
        process.Exited += (_, _) => log.Write($"[le-trade-bridge] server exited with code {SafeExitCode(process)}");
        process.BeginOutputReadLine();
        process.BeginErrorReadLine();
        Record(process, hash);
        _mod.Log($"LE.trade server started (pid {process.Id}) at {LocalUrl}{(_choices.Lan ? " and on the LAN" : "")}; log {Path.Combine(DataDir, "server.log")}");
    }

    /// <summary>Whether the server answers now (a quick look, for /trade).</summary>
    public bool Running() => Recorded() is { } r && Alive(r.Pid, r.Started);

    /// <summary>LocalExile's Node (a release has it in Tools\node); a checkout without it uses the node on the PATH.</summary>
    static string NodePath()
    {
        string bundled = Path.GetFullPath(Path.Combine("Tools", "node", OperatingSystem.IsWindows() ? "node.exe" : "node"));
        return File.Exists(bundled) ? bundled : "node";
    }

    void StopRecorded(string why)
    {
        if (Recorded() is not { } r) return;
        if (Alive(r.Pid, r.Started))
        {
            try
            {
                using var process = Process.GetProcessById(r.Pid);
                process.Kill(entireProcessTree: true);
                process.WaitForExit(5000);
                _mod.Log($"LE.trade server (pid {r.Pid}) stopped: {why}");
            }
            catch (Exception e) when (e is ArgumentException or InvalidOperationException or System.ComponentModel.Win32Exception) { }
        }
        try { File.Delete(StateFile); } catch (IOException) { }
    }

    sealed record ServerState(int Pid, DateTime Started, string Hash, int Port, bool Lan, string Tuning);

    static ServerState? Recorded()
    {
        try
        {
            if (!File.Exists(StateFile) || JsonNode.Parse(File.ReadAllText(StateFile)) is not JsonObject json) return null;
            return new ServerState((int?)json["pid"] ?? 0,
                DateTime.Parse((string?)json["started"] ?? "", CultureInfo.InvariantCulture, DateTimeStyles.RoundtripKind).ToUniversalTime(),
                (string?)json["bundle"] ?? "", (int?)json["port"] ?? 0, (bool?)json["lan"] ?? false, (string?)json["tuning"] ?? "");
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException or JsonException or FormatException or InvalidOperationException)
        {
            return null;
        }
    }

    void Record(Process process, string hash)
    {
        Directory.CreateDirectory(Root);
        var json = new JsonObject
        {
            ["pid"] = process.Id,
            ["started"] = process.StartTime.ToUniversalTime().ToString("O", CultureInfo.InvariantCulture),
            ["bundle"] = hash,
            ["port"] = _choices.Port,
            ["lan"] = _choices.Lan,
            ["tuning"] = _choices.Tuning,
            ["url"] = LocalUrl,
        };
        string temporary = StateFile + ".tmp";
        File.WriteAllText(temporary, json.ToJsonString());
        File.Move(temporary, StateFile, overwrite: true);
    }

    static bool Alive(int pid, DateTime started)
    {
        try
        {
            using var process = Process.GetProcessById(pid);
            return !process.HasExited && Math.Abs((process.StartTime.ToUniversalTime() - started).TotalSeconds) < 2;
        }
        catch (Exception e) when (e is ArgumentException or InvalidOperationException or System.ComponentModel.Win32Exception)
        {
            return false;
        }
    }

    static string Hash(string file)
    {
        using var stream = File.OpenRead(file);
        return Convert.ToHexString(SHA256.HashData(stream));
    }

    static string SafeExitCode(Process process)
    {
        try { return process.ExitCode.ToString(CultureInfo.InvariantCulture); }
        catch (InvalidOperationException) { return "?"; }
    }

    /// <summary>The server's output, appended to one file (kept under 5 MB by starting over).</summary>
    sealed class ServerLog(string path)
    {
        readonly Lock _lock = new();

        public void Write(string? line)
        {
            if (line is null) return;
            lock (_lock)
            {
                try
                {
                    if (File.Exists(path) && new FileInfo(path).Length > 5 * 1024 * 1024) File.Delete(path);
                    File.AppendAllText(path, line + Environment.NewLine);
                }
                catch (Exception e) when (e is IOException or UnauthorizedAccessException) { }
            }
        }
    }

    /// <summary>
    /// One Windows job object per Gateway process, with "kill on close": the server ends when the Gateway does, even when it
    /// crashes. Its handle is kept in the AppDomain, not in this load's statics, because a mod reload must neither close it
    /// (that would end the server) nor make a second one.
    /// </summary>
    static class Job
    {
        const string Slot = "le-trade-bridge.server-job";

        public static void Assign(int pid, IModContext mod)
        {
            if (!OperatingSystem.IsWindows()) return;
            IntPtr job = Handle();
            if (job == IntPtr.Zero) { mod.Log("no job object: the LE.trade server may outlive a crashed Gateway"); return; }
            try
            {
                using var process = Process.GetProcessById(pid);
                if (!AssignProcessToJobObject(job, process.Handle) && Marshal.GetLastWin32Error() is int error and not 0)
                {
                    // Already in this job after a reload: nothing to do. Anything else is logged.
                    if (!IsProcessInJob(process.Handle, job, out bool inside) || !inside)
                        mod.Log($"the LE.trade server is not tied to the Gateway (error {error})");
                }
            }
            catch (Exception e) when (e is ArgumentException or InvalidOperationException or System.ComponentModel.Win32Exception) { }
        }

        static readonly Lock Creating = new();

        static IntPtr Handle()
        {
            lock (Creating)
            {
                if (AppDomain.CurrentDomain.GetData(Slot) is IntPtr existing && existing != IntPtr.Zero) return existing;
                IntPtr job = CreateJobObjectW(IntPtr.Zero, null);
                if (job == IntPtr.Zero) return IntPtr.Zero;
                var info = new JOBOBJECT_EXTENDED_LIMIT_INFORMATION { BasicLimitInformation = { LimitFlags = 0x2000 } }; // KILL_ON_JOB_CLOSE
                int size = Marshal.SizeOf<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>();
                IntPtr buffer = Marshal.AllocHGlobal(size);
                try
                {
                    Marshal.StructureToPtr(info, buffer, false);
                    if (!SetInformationJobObject(job, 9, buffer, (uint)size)) { CloseHandle(job); return IntPtr.Zero; } // ExtendedLimitInformation
                }
                finally { Marshal.FreeHGlobal(buffer); }
                AppDomain.CurrentDomain.SetData(Slot, job);
                return job;
            }
        }

        [StructLayout(LayoutKind.Sequential)]
        struct JOBOBJECT_BASIC_LIMIT_INFORMATION
        {
            public long PerProcessUserTimeLimit, PerJobUserTimeLimit;
            public uint LimitFlags;
            public UIntPtr MinimumWorkingSetSize, MaximumWorkingSetSize;
            public uint ActiveProcessLimit;
            public UIntPtr Affinity;
            public uint PriorityClass, SchedulingClass;
        }

        [StructLayout(LayoutKind.Sequential)]
        struct IO_COUNTERS { public ulong ReadOperationCount, WriteOperationCount, OtherOperationCount, ReadTransferCount, WriteTransferCount, OtherTransferCount; }

        [StructLayout(LayoutKind.Sequential)]
        struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION
        {
            public JOBOBJECT_BASIC_LIMIT_INFORMATION BasicLimitInformation;
            public IO_COUNTERS IoInfo;
            public UIntPtr ProcessMemoryLimit, JobMemoryLimit, PeakProcessMemoryUsed, PeakJobMemoryUsed;
        }

        [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
        static extern IntPtr CreateJobObjectW(IntPtr attributes, string? name);
        [DllImport("kernel32.dll", SetLastError = true)]
        static extern bool SetInformationJobObject(IntPtr job, int infoClass, IntPtr info, uint length);
        [DllImport("kernel32.dll", SetLastError = true)]
        static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
        [DllImport("kernel32.dll", SetLastError = true)]
        static extern bool IsProcessInJob(IntPtr process, IntPtr job, out bool result);
        [DllImport("kernel32.dll", SetLastError = true)]
        static extern bool CloseHandle(IntPtr handle);
    }
}

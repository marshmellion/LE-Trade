using System.Collections.Concurrent;
using System.Globalization;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using GameServer.Core.Protocol.Instance;
using GameServer.Core.Protocol.Login;
using GameServer.Modding;

namespace LeTrade.Bridge;

/// <summary>
/// ASYNC-TRADE.md phase A: what lies in each character's Merchant Tab (LocalExile's async-trade stash, ADR 0005) goes to
/// LE.trade as a snapshot per account and league, <c>data/mods/le-trade-bridge/merchant/&lt;account&gt;@&lt;league&gt;.json</c>, written whenever it
/// changes. LE.trade turns the priced items into Listings and drops the ones that left. A snapshot stays when its character
/// logs out, so the Listings stay buyable (offline sales). Read on the character's own connection tick, once a second.
/// </summary>
sealed partial class MerchantShops(IModContext mod, PriceNotes notes, MerchantSales sales)
{
    public static readonly string Folder = Path.Combine("data", "mods", "le-trade-bridge", "merchant");
    static readonly JsonSerializerOptions Compact = new() { WriteIndented = false };

    readonly ConcurrentDictionary<string, long> _lastRead = new(StringComparer.OrdinalIgnoreCase);
    readonly ConcurrentDictionary<string, string> _written = new(StringComparer.OrdinalIgnoreCase);
    readonly ConcurrentDictionary<string, string> _told = new(StringComparer.OrdinalIgnoreCase);
    /// <summary>Prices the client gave an item on the cursor (C→S 0x01a1 with the flag), by item id, until it lands in the tab.</summary>
    readonly ConcurrentDictionary<uint, (string Note, long At)> _cursorNotes = new();
    const long CursorNoteMs = 120_000;

    /// <summary>
    /// C→S 0x01a1 seen before the Gateway handles it (nothing is taken from it). "Set Item Price" in the Merchant window prices
    /// the held item first, then places it (0x002a); LocalExile (0.6.1-async) saves that note on the cursor item but the item
    /// reaches the tab without it. The note is kept here and put back on the item once it lies in the tab (Tick).
    /// </summary>
    public Task<bool> OnSetNote(Player player, byte[] bytes)
    {
        try
        {
            var req = InstanceItems.ReadSetItemNote(bytes);
            if (req.Flag && !string.IsNullOrWhiteSpace(req.Note)) _cursorNotes[req.ItemId] = (req.Note.Trim(), Environment.TickCount64);
            // The 0x002a that follows places the priced cursor item: the tab must be Public by then (KeepNotes).
            if (req.Flag && player.TradeStashOpen && !player.Character.Ssf) KeepNotes(player, TradeStashOf(player));
        }
        catch (Exception e) when (e is InvalidDataException or ArgumentException or IndexOutOfRangeException) { }
        return Task.FromResult(false);
    }

    /// <summary>
    /// Makes every visible Merchant Tab Public (LocalExile main keeps merchant tabs Public itself; this stays for older saves
    /// on older builds). LocalExile (v0.6.1-beta, AccountStash.Place / AddStacked) drops the price note
    /// of an item put into a tab that is not Public, so a price set in the dialog never reached the tab. New Merchant Tabs are
    /// created Public; tabs from older saves are not (S→C 0x0136 flags 0x02 instead of 0x0a, live 2026-11-27). A price
    /// set on an item already lying in the tab worked, which is why only the second try took.
    /// </summary>
    void KeepNotes(Player player, AccountStash trade)
    {
        foreach (var t in trade.Records(null))
            if (!t.Hidden && !trade.IsPublic(t.Index) && trade.SetPublic(t.Index, true))
                mod.Log($"merchant tab {t.Index} \"{t.Name}\" of {player.Character.Account ?? CharacterName(player)}: made Public, so price notes survive placing items");
    }

    /// <summary>The tick work: reads the character's Merchant Tab once a second and writes its snapshot when it changed.</summary>
    public async Task Tick(Player player, double seconds)
    {
        if (player.Character.Ssf) return;
        string account = player.Character.Account ?? CharacterName(player);
        string league = player.Character.League ?? "";
        string key = $"{account}@{league}";
        long now = Environment.TickCount64;
        if (_lastRead.TryGetValue(key, out long last) && now - last < 1000) return;
        _lastRead[key] = now;

        AccountStash trade;
        try { trade = TradeStashOf(player); }
        catch (InvalidOperationException) { return; } // SSF, refused by the stash itself
        KeepNotes(player, trade);
        // Sales LE.trade carried out since the last look (phase B): tell this client before reading the tab again.
        await sales.Deliver(player, trade, key);
        var catalog = ItemsFor(player);
        var items = new JsonArray();
        var unreadable = new List<(uint Id, string Name, string Note)>();
        for (int tab = 0; tab < trade.Count; tab++)
        {
            var (_, inside) = trade.Inventory(tab);
            foreach (var original in inside)
            {
                var placed = original;
                // A price set on the cursor that did not survive the placement: put it back (see OnSetNote).
                if (string.IsNullOrWhiteSpace(placed.Item.Note) && _cursorNotes.TryRemove(placed.Id, out var pending)
                    && now - pending.At < CursorNoteMs && trade.SetItemNote(tab, placed.Id, pending.Note) is { } priced)
                {
                    placed = priced;
                    await SendTabChange(player, trade, tab, [priced.Id], [priced], $"le-trade-bridge: price \"{pending.Note}\" kept on item {priced.Id}");
                    mod.Log($"merchant tab of {key}: kept the price \"{pending.Note}\" set on the cursor for item {priced.Id}");
                }
                var item = placed.Item;
                var described = Describe(item, catalog);
                var price = notes.Parse(item.Note);
                if (price is null && !string.IsNullOrWhiteSpace(item.Note)) unreadable.Add((placed.Id, (string?)described["name"] ?? "item", item.Note!));
                items.Add(new JsonObject
                {
                    ["itemId"] = placed.Id,
                    ["tab"] = tab,
                    ["x"] = placed.X,
                    ["y"] = placed.Y,
                    ["note"] = item.Note,
                    ["price"] = price is { } p ? new JsonObject { ["amount"] = p.Amount, ["currency"] = p.Currency } : null,
                    ["item"] = described,
                });
            }
        }
        // The tabs as the Merchant window shows them (ADR 0005, synced layout): every visible tab with its name, colour and
        // button order, so LE.trade shows the same tabs, in the same order, with the items in the same cells.
        var tabs = new JsonArray();
        foreach (var t in trade.Records(null).Where(t => !t.Hidden).OrderBy(t => t.Position).ThenBy(t => t.Index))
            tabs.Add(new JsonObject
            {
                ["tab"] = t.Index, ["name"] = t.Name, ["position"] = t.Position, ["type"] = t.Type,
                ["colour"] = new JsonObject { ["r"] = t.R, ["g"] = t.G, ["b"] = t.B },
                ["width"] = trade.Inventory(t.Index).Slot.Width, ["height"] = trade.Inventory(t.Index).Slot.Height,
            });
        var snapshot = new JsonObject
        {
            ["protocol"] = 1,
            ["account"] = account,
            ["league"] = league,
            ["character"] = CharacterName(player),
            ["tabs"] = tabs,
            ["items"] = items,
        };
        string body = snapshot.ToJsonString(Compact);
        if (!_written.TryGetValue(key, out var before) || before != body)
        {
            snapshot["updated"] = DateTime.UtcNow.ToString("O", CultureInfo.InvariantCulture);
            try
            {
                Directory.CreateDirectory(Folder);
                string file = Path.Combine(Folder, FileName(key));
                string temporary = file + ".tmp";
                File.WriteAllText(temporary, snapshot.ToJsonString());
                File.Move(temporary, file, overwrite: true);
                _written[key] = body;
                if (before is not null || items.Count > 0) mod.Log($"merchant tab of {key}: {items.Count} item(s), {items.Count(i => i?["price"] is not null)} priced");
            }
            catch (Exception e) when (e is IOException or UnauthorizedAccessException) { mod.Log($"writing the merchant snapshot of {key} failed: {e.Message}"); }
        }

        // An item whose note LE.trade cannot read is not listed: tell the character once per note.
        var me = PlayerOf(player);
        foreach (var (id, name, note) in unreadable)
        {
            string told = $"{key}|{id}";
            if (_told.TryGetValue(told, out var said) && said == note) continue;
            _told[told] = note;
            await me.Tell($"LE.trade: {name} is not listed: its price \"{note}\" is not one LE.trade reads (e.g. ~price 3 divine, ~b/o 40 chaos).");
        }
    }

    /// <summary>A snapshot's file name: the account and league, with anything a file name cannot hold replaced.</summary>
    public static string FileName(string key) => Unsafe().Replace(key, "_") + ".json";

    [GeneratedRegex(@"[^A-Za-z0-9@._ -]")]
    private static partial Regex Unsafe();

    /// <summary>The item as LE.trade reads it (le-trade/server/src/domain/game-item.ts): its base and mods by their game data
    /// ids, its name as the game shows it, and its states.</summary>
    internal static JsonObject Describe(Item item, ItemCatalog catalog)
    {
        var type = catalog.ByHash(item.TypeHash);
        var mods = new JsonArray();
        foreach (var m in item.Mods)
        {
            mods.Add(new JsonObject
            {
                ["id"] = catalog.Mods.ByHash(m.Hash)?.Id ?? $"0x{m.Hash:x4}",
                ["section"] = m.Section switch
                {
                    ModSection.Implicit => "implicit", ModSection.Explicit => "explicit", ModSection.Enchant => "enchant",
                    ModSection.Scourge => "scourge", _ => "hidden",
                },
                ["values"] = new JsonArray([.. m.Values.Select(v => (JsonNode)v)]),
            });
        }
        var sockets = new JsonArray();
        if (item.Sockets.Count > 0)
        {
            var groups = item.Links ?? [.. item.Sockets.Select(_ => (byte)1)];
            int at = 0;
            foreach (byte size in groups)
            {
                string group = string.Concat(item.Sockets.Skip(at).Take(size).Select(s => s.Colour switch
                {
                    SocketColour.Red => 'R', SocketColour.Green => 'G', SocketColour.Blue => 'B', SocketColour.White => 'W',
                    SocketColour.Abyss => 'A', _ => 'D',
                }));
                at += size;
                if (group.Length > 0) sockets.Add(group);
            }
        }
        var influences = new JsonArray();
        foreach (var (flag, name) in new[] { (ItemInfluence.Shaper, "shaper"), (ItemInfluence.Elder, "elder"), (ItemInfluence.Crusader, "crusader"),
                     (ItemInfluence.Redeemer, "redeemer"), (ItemInfluence.Hunter, "hunter"), (ItemInfluence.Warlord, "warlord") })
            if (item.Influences.HasFlag(flag)) influences.Add(name);
        return new JsonObject
        {
            ["base"] = type?.Id,
            ["baseName"] = type?.Name,
            ["name"] = item.NameWords.Count > 0 ? Rolls.NameOf(item.NameWords) : null,
            ["rarity"] = item.Rarity.ToString().ToLowerInvariant(),
            ["ilvl"] = item.ItemLevel,
            ["quality"] = item.Quality,
            ["identified"] = item.Identified,
            ["corrupted"] = item.Corrupted,
            ["mirrored"] = item.Mirrored,
            ["split"] = item.Split,
            ["synthesised"] = item.Synthesised,
            ["fractured"] = item.FracturedCount,
            ["stack"] = item.StackSize,
            // A skill gem's level (from its experience), for its price; null for everything else.
            ["gemLevel"] = type?.Class is { } cls && cls.Contains("Gem", StringComparison.Ordinal) ? catalog.GemLevel(item) : null,
            ["influences"] = influences,
            ["sockets"] = sockets,
            ["mods"] = mods,
        };
    }
}

/// <summary>
/// The price a player writes on an item (its Price Note, ADR 0005): <c>~price 3 divine</c> or <c>~b/o 40 chaos</c>, whole
/// numbers, in a currency LE.trade knows (its <c>currencies.json</c>, shipped in the mod's server folder).
/// </summary>
sealed partial class PriceNotes
{
    readonly Dictionary<string, string> _currencyByWord = new(StringComparer.OrdinalIgnoreCase);
    readonly Dictionary<string, (string Metadata, string Text)> _currencies = new(StringComparer.OrdinalIgnoreCase);

    /// <summary>A currency's BaseItemTypes id (Metadata/Items/Currency/…), for its type hash; null when LE.trade does not know it.</summary>
    public string? MetadataOf(string currency) => _currencies.TryGetValue(currency, out var c) ? c.Metadata : null;

    /// <summary>A currency's name as the game writes it ("Divine Orb").</summary>
    public string TextOf(string currency) => _currencies.TryGetValue(currency, out var c) ? c.Text : currency;

    public PriceNotes(string serverFolder)
    {
        // The short names players write, for the currencies LE.trade prices in.
        string[][] aliases =
        [
            ["chaos", "chaos", "c", "chaos orb", "chaos orbs"],
            ["divine", "divine", "div", "divines", "divine orb", "divine orbs", "d"],
            ["exalted", "exalted", "exalt", "exalts", "exa", "ex", "exalted orb", "exalted orbs"],
            ["mirror", "mirror", "mirrors", "mir", "mirror of kalandra"],
        ];
        foreach (var (id, metadata, text) in Currencies(serverFolder)) _currencies[id] = (metadata, text);
        var known = _currencies.Keys.ToHashSet(StringComparer.OrdinalIgnoreCase);
        foreach (var row in aliases)
            if (known.Count == 0 || known.Contains(row[0]))
                foreach (string word in row.Skip(1)) _currencyByWord[word] = row[0];
        foreach (string id in known) _currencyByWord.TryAdd(id, id);
    }

    static List<(string Id, string Metadata, string Text)> Currencies(string serverFolder)
    {
        try
        {
            string file = Path.Combine(serverFolder, "data", "currencies.json");
            if (!File.Exists(file) || JsonNode.Parse(File.ReadAllText(file))?["currencies"] is not JsonArray list) return [];
            return [.. list.Select(c => ((string?)c?["id"], (string?)c?["metadata"], (string?)c?["text"]))
                .Where(c => c.Item1 is not null && c.Item2 is not null).Select(c => (c.Item1!, c.Item2!, c.Item3 ?? c.Item1!))];
        }
        catch (Exception e) when (e is IOException or JsonException or InvalidOperationException) { return []; }
    }

    /// <summary>The price in a note, or null when there is none LE.trade reads.</summary>
    public (int Amount, string Currency)? Parse(string? note)
    {
        if (string.IsNullOrWhiteSpace(note)) return null;
        var m = Note().Match(note.Trim());
        if (!m.Success || !int.TryParse(m.Groups["amount"].Value, NumberStyles.None, CultureInfo.InvariantCulture, out int amount) || amount <= 0) return null;
        return _currencyByWord.TryGetValue(m.Groups["currency"].Value.Trim(), out var id) ? (amount, id) : null;
    }

    [GeneratedRegex(@"^~(?:price|b/o)\s+(?<amount>\d+)\s+(?<currency>[A-Za-z][A-Za-z ]*?)\s*$", RegexOptions.IgnoreCase)]
    private static partial Regex Note();
}

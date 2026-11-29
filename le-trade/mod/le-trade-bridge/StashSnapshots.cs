using System.Collections.Concurrent;
using System.Globalization;
using System.Text.Json;
using System.Text.Json.Nodes;
using GameServer.Core.Protocol.Instance;
using GameServer.Modding;

namespace LeTrade.Bridge;

/// <summary>
/// LE.trade's Wealth page: what an account owns in one league goes to LE.trade as a snapshot,
/// <c>data/mods/le-trade-bridge/stash/&lt;account&gt;@&lt;league&gt;.json</c>: every tab of the personal stash with its items, the character's
/// main inventory, the account's gold and the Merchant Tab earnings not yet collected. LE.trade prices it (Faustus's
/// exchange for currency and other stackables, Fair Value for equipment) and keeps the net worth over time.
/// Read on the character's own connection tick, every two seconds; a cheap fingerprint (item ids, stack sizes, cells)
/// decides whether the items are described and the file is written again. Equipped items are not part of it.
/// </summary>
sealed class StashSnapshots(IModContext mod)
{
    public static readonly string Folder = Path.Combine("data", "mods", "le-trade-bridge", "stash");
    const long ReadEveryMs = 2000;

    readonly ConcurrentDictionary<string, long> _lastRead = new(StringComparer.OrdinalIgnoreCase);
    readonly ConcurrentDictionary<string, long> _fingerprint = new(StringComparer.OrdinalIgnoreCase);

    public Task Tick(Player player, double seconds)
    {
        if (player.Character.Ssf) return Task.CompletedTask;
        string account = player.Character.Account ?? CharacterName(player);
        string league = player.Character.League ?? "";
        string key = $"{account}@{league}";
        long now = Environment.TickCount64;
        if (_lastRead.TryGetValue(key, out long last) && now - last < ReadEveryMs) return Task.CompletedTask;
        _lastRead[key] = now;

        AccountStash stash;
        try { stash = PersonalStashOf(player); }
        catch (InvalidOperationException) { return Task.CompletedTask; }
        var bag = ItemsOf(player).Items(PlayerInventories.MainInventory);
        AccountStash? trade = null;
        try { trade = TradeStashOf(player); }
        catch (InvalidOperationException) { } // no Merchant Tab (SSF): no earnings

        // Fingerprint: what is where, how many; the gold and the earnings. Equal: nothing to write.
        var hash = new HashCode();
        hash.Add(stash.Count);
        for (int tab = 0; tab < stash.Count; tab++)
        {
            hash.Add(tab);
            foreach (var placed in stash.Inventory(tab).Items) { hash.Add(placed.Id); hash.Add(placed.Item.StackSize); hash.Add(placed.X); hash.Add(placed.Y); }
        }
        hash.Add(-1);
        foreach (var placed in bag) { hash.Add(placed.Id); hash.Add(placed.Item.StackSize); }
        hash.Add(stash.Gold);
        var earnings = trade?.TradeEarnings();
        if (earnings is not null) foreach (var e in earnings) hash.Add(e);
        long print = hash.ToHashCode();
        if (_fingerprint.TryGetValue(key, out long before) && before == print) return Task.CompletedTask;

        var catalog = ItemsFor(player);
        var records = stash.Records(null).ToDictionary(t => (int)t.Index);
        // Map and unique tabs keep their items on pages (child tabs with a page key, LocalExile AccountStash.Map/Unique):
        // a page's items count under the tab the player sees, and the pages are not listed on their own.
        var pages = new Dictionary<int, List<InventoryItem>>();
        for (int tab = 0; tab < stash.Count; tab++)
        {
            int root = tab;
            for (int guard = 0; guard < 8 && stash.UniqueParent(root) is int up && up != root && up >= 0 && up < stash.Count; guard++) root = up;
            if (root == tab) continue;
            if (!pages.TryGetValue(root, out var list)) pages[root] = list = [];
            list.AddRange(stash.Inventory(tab).Items);
        }
        var tabs = new JsonArray();
        int count = 0;
        for (int tab = 0; tab < stash.Count; tab++)
        {
            int parent = stash.UniqueParent(tab);
            if (parent != tab && parent >= 0 && parent < stash.Count) continue; // a page: counted with its tab
            var inside = stash.Inventory(tab).Items.Concat(pages.GetValueOrDefault(tab) ?? []).ToList();
            records.TryGetValue(tab, out var record);
            bool hidden = record?.Hidden ?? !stash.IsShownTab(tab);
            // A hidden tab is listed only when it holds something.
            if (hidden && inside.Count == 0) continue;
            var items = new JsonArray();
            foreach (var placed in inside) items.Add(Entry(placed, catalog));
            count += items.Count;
            tabs.Add(new JsonObject
            {
                ["tab"] = tab,
                ["name"] = stash.NameOf(tab),
                ["type"] = stash.TypeOf(tab),
                ["position"] = record?.Position ?? tab,
                ["hidden"] = hidden,
                ["colour"] = record is null ? null : new JsonObject { ["r"] = record.R, ["g"] = record.G, ["b"] = record.B },
                ["items"] = items,
            });
        }
        var inventory = new JsonArray();
        foreach (var placed in bag) inventory.Add(Entry(placed, catalog));
        var owed = new JsonArray();
        if (earnings is not null)
            foreach (var (currency, amount) in earnings)
                owed.Add(new JsonObject { ["base"] = catalog.ByHash(currency)?.Id ?? $"0x{currency:x8}", ["amount"] = amount });

        var snapshot = new JsonObject
        {
            ["protocol"] = 1,
            ["account"] = account,
            ["league"] = league,
            ["character"] = CharacterName(player),
            ["gold"] = stash.Gold,
            ["tabs"] = tabs,
            ["inventory"] = inventory,
            ["earnings"] = owed,
            ["updated"] = DateTime.UtcNow.ToString("O", CultureInfo.InvariantCulture),
        };
        try
        {
            Directory.CreateDirectory(Folder);
            string file = Path.Combine(Folder, MerchantShops.FileName(key));
            string temporary = file + ".tmp";
            File.WriteAllText(temporary, snapshot.ToJsonString());
            File.Move(temporary, file, overwrite: true);
            bool first = !_fingerprint.ContainsKey(key);
            _fingerprint[key] = print;
            if (first) mod.Log($"stash of {key}: {tabs.Count} tab(s), {count} item(s), {inventory.Count} in the inventory");
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException or JsonException)
        {
            mod.Log($"writing the stash snapshot of {key} failed: {e.Message}");
        }
        return Task.CompletedTask;
    }

    static JsonObject Entry(InventoryItem placed, ItemCatalog catalog) => new()
    {
        ["itemId"] = placed.Id,
        ["x"] = placed.X,
        ["y"] = placed.Y,
        ["item"] = MerchantShops.Describe(placed.Item, catalog),
    };
}

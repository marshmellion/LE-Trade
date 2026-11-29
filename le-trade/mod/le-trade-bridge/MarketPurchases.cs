using System.Collections.Concurrent;
using System.Globalization;
using System.Net.Http.Json;
using System.Text.Json;
using System.Text.Json.Nodes;
using GameServer.Core.Protocol.Instance;
using GameServer.Modding;

namespace LeTrade.Bridge;

/// <summary>
/// ASYNC-TRADE.md phase C, ADR 0006: buying in game the native way. "Travel to Hideout" on LE.trade brings the character to
/// the seller's hideout – a player's own, or the shared Market Hideout (owner <see cref="MarketOwner"/>) for a simulated
/// merchant. There Faustus offers "Purchase Items" (NPCTalk 3548, category BuyAsyncTrade, shown with the flag the mod grants
/// in hideouts that are not the visitor's own); this class answers it with the merchant window (S→C 0x8c in async-trade
/// mode) holding the seller's Merchant Tabs, and carries out a purchase (C→S 0x88 / 0x8a) itself: the offer is secured,
/// the buyer pays natively (inventory, then stash) and gets the item, then the seller's side follows (a player: the item
/// leaves their Merchant Tab and the price goes to their Earnings; a simulated merchant: the offer leaves LE.trade's stock).
/// </summary>
sealed class MarketPurchases(IModContext mod, PriceNotes notes, MerchantSales sales, Func<int> port, bool asyncWindow)
{
    /// <summary>The owner of the Market Hideout, the shared hideout of the simulated merchants (ADR 0006).</summary>
    public const string MarketOwner = "LE.trade Market";

    static readonly HttpClient Http = new() { Timeout = TimeSpan.FromSeconds(5) };

    /// <summary>Why a character is on its way or in a hideout: whose items to show at Faustus, and which one to point at.</summary>
    sealed record Visit(string Kind, string Owner, string? OfferId, string? Account, string? League, uint? ItemId);

    /// <summary>What one item of an open merchant window is: a simulated merchant's offer, or an item in a player's tab.</summary>
    sealed record Entry(string Kind, string Name, int Amount, string Currency, string? OfferId,
        string? Account, string? League, int SellerTab, uint SellerItemId, string? Note, string Seller);

    readonly ConcurrentDictionary<string, Visit> _visits = new(StringComparer.OrdinalIgnoreCase);
    readonly ConcurrentDictionary<string, bool> _travelling = new(StringComparer.OrdinalIgnoreCase);
    readonly ConcurrentDictionary<string, bool> _opened = new(StringComparer.OrdinalIgnoreCase);
    /// <summary>The character's Player of the area it left: the window waits for the next one (a hideout it is already in is
    /// entered anew, and LocalExile gives every area entry its own Player).</summary>
    readonly ConcurrentDictionary<string, Player> _departed = new(StringComparer.OrdinalIgnoreCase);
    /// <summary>When the client reported the area generated (C→S 0x007d), by character: the window opens a while after it,
    /// once the client has Faustus (sent right after 0x007d it is dropped, test 2026-11-26 20:19).</summary>
    readonly ConcurrentDictionary<string, long> _generated = new(StringComparer.OrdinalIgnoreCase);
    const long OpenDelayMs = 1000;

    /// <summary>C→S 0x007d (area generated): noted, then the Gateway handles it as always.</summary>
    public Task<bool> OnAreaGenerated(Player player, byte[] bytes)
    {
        _generated[CharacterName(player)] = Environment.TickCount64;
        return Task.FromResult(false);
    }
    readonly ConcurrentDictionary<OpenShop, Dictionary<uint, Entry>> _windows = new(ReferenceEqualityComparer.Instance);
    uint _nextItemId = 0x70000000;

    // ---- Travel ----

    /// <summary>The "travel" request: <c>{who, kind: market|player, owner, offerId? | account, league, itemId}</c>. The character
    /// (by name or account) must be in game; the move happens on its own next tick.</summary>
    public (bool Ok, string Message) Travel(JsonObject request)
    {
        string who = (string?)request["who"] ?? "", kind = (string?)request["kind"] ?? "", owner = (string?)request["owner"] ?? "";
        var player = InGame.Keys.FirstOrDefault(p => !p.Closed && (string.Equals(CharacterName(p), who, StringComparison.OrdinalIgnoreCase)
            || string.Equals(p.Character.Account, who, StringComparison.OrdinalIgnoreCase)));
        if (player is null) return (false, $"{who} is not in game");
        if (kind is not ("market" or "player") || owner.Length == 0) return (false, "kind (market|player) and owner are required");
        if (kind == "player" && string.Equals(owner, CharacterName(player), StringComparison.OrdinalIgnoreCase)) return (false, "that is your own Merchant Tab");
        string name = CharacterName(player);
        _visits[name] = new Visit(kind, owner, (string?)request["offerId"], (string?)request["account"], (string?)request["league"], (uint?)request["itemId"]);
        _opened.TryRemove(name, out _);
        _travelling[name] = true;
        return (true, kind == "market" ? $"{name} travels to the Market Hideout ({owner})" : $"{name} travels to {owner}'s hideout");
    }

    /// <summary>The character a "travel" request moves (by character or account name), for LE.trade's reservation.</summary>
    public static string? CharacterOf(string who) =>
        InGame.Keys.FirstOrDefault(p => !p.Closed && (string.Equals(CharacterName(p), who, StringComparison.OrdinalIgnoreCase)
            || string.Equals(p.Character.Account, who, StringComparison.OrdinalIgnoreCase))) is { } p ? CharacterName(p) : null;

    /// <summary>Tick: carries out a pending travel, and once the character stands in the hideout it travelled to, opens Faustus's
    /// "Purchase Items" with the seller's items (the item it came for is in the first tab it shows).</summary>
    public async Task Tick(Player player, double seconds)
    {
        await CheckBought(player);
        string name = CharacterName(player);
        if (_travelling.TryRemove(name, out _) && _visits.TryGetValue(name, out var visit))
        {
            string ownerName = visit.Kind == "market" ? MarketOwner : visit.Owner;
            var hideout = visit.Kind == "player"
                ? HideoutCatalog.Selected(CharacterSaves.Load(visit.Owner)?.SelectedHideout)
                : HomeHideout(player) ?? HideoutCatalog.Selected(null);
            if (hideout is null) { await PlayerOf(player).Tell("LE.trade: no hideout to travel to."); return; }
            // Always travel, also when already in that hideout: as on PoE the character lands beside Faustus with the window open.
            {
                // As on PoE: arrive beside Faustus, not at the waypoint (ArriveAt wins over the hideout's waypoint arrival).
                var at = FaustusCell(hideout, ownerName, visit.Kind == "player" ? visit.Owner : null);
                var transfer = at is { } cell
                    ? new PendingTransfer(hideout.AreaHash16, 0, false, ArriveAt: (cell.X + 3, cell.Y + 3)) { InstanceOwner = ownerName }
                    : new PendingTransfer(hideout.AreaHash16, 0, false, AtWaypoint: true) { InstanceOwner = ownerName };
                _departed[name] = player;
                _generated.TryRemove(name, out _); // the next 0x007d is the hideout's
                await ChangeArea(player, transfer, $"le-trade-bridge: travel to {ownerName}'s {hideout.Name}" + (at is { } c ? $", beside Faustus at ({c.X}, {c.Y})" : ""));
                return;
            }
        }
        if (_departed.TryGetValue(name, out var left))
        {
            if (ReferenceEquals(left, player)) return; // still the area it left
            _departed.TryRemove(name, out _);
        }
        // Left the seller's hideout (Leave Hideout, /hideout, a portal) after its window opened: the visit is over, and what
        // LE.trade held for this buyer since "Travel to Hideout" is free again.
        if (_opened.ContainsKey(name) && _visits.TryGetValue(name, out var was)
            && !string.Equals(player.InstanceOwner, was.Kind == "market" ? MarketOwner : was.Owner, StringComparison.OrdinalIgnoreCase))
        {
            _opened.TryRemove(name, out _);
            _visits.TryRemove(name, out _);
            if (await Post("/api/le/game/release", new { buyer = name }) is { } failed) mod.Log($"release of {name}'s reservations: {failed}");
            return;
        }
        if (_opened.ContainsKey(name) || !_visits.TryGetValue(name, out var here)) return;
        if (!_generated.TryGetValue(name, out long generated) || Environment.TickCount64 - generated < OpenDelayMs) return;
        string expected = here.Kind == "market" ? MarketOwner : here.Owner;
        if (HideoutCatalog.ByArea(player.Layout.Hash) is null || !string.Equals(player.InstanceOwner, expected, StringComparison.OrdinalIgnoreCase)) return;
        uint faustus; SpawnedNpc? npc;
        lock (player.Npcs)
        {
            var f = player.Npcs.FirstOrDefault(n => n.Value.Npc.Id.Contains("Faustus", StringComparison.Ordinal));
            (faustus, npc) = (f.Key, f.Value);
        }
        if (npc is null) return; // not placed yet: next tick
        _opened[name] = true;
        RememberFaustus(player.Layout.Hash, expected, (npc.X, npc.Y));
        await PlayerOf(player).Tell(here.Kind == "market"
            ? $"LE.trade Market: {here.Owner}'s items – Faustus → Purchase Items."
            : $"{here.Owner}'s hideout: their Merchant Tabs – Faustus → Purchase Items.");
        await Open(player, faustus, npc, here);
    }

    // ---- The window ----

    /// <summary>Faustus's "Purchase Items" (category BuyAsyncTrade): the window of the hideout's seller.</summary>
    public async Task<bool> OnNpcOption(NpcOption option)
    {
        if (option.Category != "BuyAsyncTrade") return false;
        var player = option.Player;
        uint npcObject = player.TalkingTo;
        SpawnedNpc? npc;
        lock (player.Npcs) npc = player.Npcs.GetValueOrDefault(npcObject);
        if (npc is null) return false;
        await option.ModPlayer.Send(InstanceNpcs.Talk(0), "0x0084 close NPC dialogue for Purchase Items");
        string owner = player.InstanceOwner ?? "";
        Visit visit;
        if (string.Equals(owner, MarketOwner, StringComparison.OrdinalIgnoreCase))
        {
            if (!_visits.TryGetValue(CharacterName(player), out var v) || v.Kind != "market")
            {
                await option.ModPlayer.Tell("LE.trade Market: pick an item on LE.trade and press \"Travel to Hideout\" to see its merchant here.");
                return true;
            }
            visit = v;
        }
        else visit = new Visit("player", owner, null, null, null, null);
        await Open(player, npcObject, npc, visit);
        return true;
    }

    async Task Open(Player player, uint npcObject, SpawnedNpc npc, Visit visit)
    {
        var me = PlayerOf(player);
        var tabs = visit.Kind == "market" ? await MarketTabs(visit, CharacterName(player)) : PlayerTabs(visit);
        if (tabs is null || tabs.Count == 0)
        {
            await me.Tell(visit.Kind == "market" ? $"LE.trade Market: {visit.Owner} has nothing left to sell." : $"{visit.Owner} has nothing for sale.");
            return;
        }
        // One shop inventory per tab (manager 1), then S→C 0x8c with the tab names; async mode titles it "Merchant".
        var slot = asyncWindow ? new InstanceInventories.Slot(NpcShops.Tab.Row, NpcShops.Tab.Flags, 12, 12) : NpcShops.Tab;
        var ids = tabs.Select((_, i) => NpcShops.FirstTabId + (uint)i).ToList();
        var dict = new Dictionary<uint, (uint Tab, InventoryItem Item)>();
        var entries = new Dictionary<uint, Entry>();
        for (int i = 0; i < tabs.Count; i++)
            foreach (var (placed, entry) in tabs[i].Items) { dict[placed.Id] = (ids[i], placed); entries[placed.Id] = entry; }
        var shop = new OpenShop(npc, dict) { StockKey = StockKey, Finite = Finite(player, dict.Values.Select(v => v.Item)) };
        foreach (var old in _windows.Keys.Where(k => ReferenceEquals(k, player.Shop)).ToList()) _windows.TryRemove(old, out _);
        _windows[shop] = entries;
        lock (player.Npcs) player.Shop = shop;
        // The target first: the client keeps it (0x008e with error 0, Ghidra case 0x20 → instance+0xc5d0) for the window
        // that opens next.
        await Highlight(me, visit, dict, entries);
        for (int i = 0; i < tabs.Count; i++)
            await me.Send(InstanceInventories.AddInventory(ids[i], slot, NpcShops.Manager, [.. tabs[i].Items.Select(t => t.Placed)]),
                $"0x00c0 le-trade merchant tab {ids[i]} \"{tabs[i].Name}\": {tabs[i].Items.Count} item(s)");
        player.InNpcTalk = false;
        await me.Send(InstanceNpcs.Dialogue(npcObject, 0, asyncWindow, ids, [.. tabs.Select(t => new InstanceNpcs.Choice(t.Colour, t.Name))]),
            $"0x008c le-trade merchant window of {visit.Owner}: {string.Join(", ", tabs.Select(t => t.Name))}");
    }

    /// <summary>As on PoE after "Travel to Hideout": the item the buyer came for is marked in the open window (S→C 0x008e,
    /// error 0 = no warning; its price as the cost list).</summary>
    async Task Highlight(IPlayer me, Visit visit, Dictionary<uint, (uint Tab, InventoryItem Item)> dict, Dictionary<uint, Entry> entries)
    {
        var target = entries.FirstOrDefault(e => visit.Kind == "market"
            ? visit.OfferId is not null && e.Value.OfferId == visit.OfferId
            : visit.ItemId is uint wanted && e.Value.SellerItemId == wanted);
        if (target.Value is null || !dict.TryGetValue(target.Key, out var where)) return;
        var costs = notes.MetadataOf(target.Value.Currency) is { } metadata
            ? new List<(uint, uint)> { (InstanceEntities.ObjectTypeHash(metadata), (uint)target.Value.Amount) } : [];
        await me.Send(InstanceAsyncTrade.EncodeTargetHighlight(0, where.Tab, target.Key, 0, costs),
            $"0x008e le-trade highlight {target.Value.Name} (tab {where.Tab}, item {target.Key})");
    }

    // ---- Where Faustus stands ----

    static readonly string FaustusFile = Path.Combine("data", "mods", "le-trade-bridge", "faustus-cells.json");
    readonly Lock _faustusLock = new();

    static string FaustusKey(ushort area, string owner) => $"{area:x4}@{owner.ToLowerInvariant()}";

    /// <summary>Faustus's cell in that hideout: where he stood last time (recorded on arrival), else LocalExile's own placement
    /// of the hideout NPCs (HideoutScene with the owner's saved placements, without the floor map, so close but not exact).</summary>
    (int X, int Y)? FaustusCell(HideoutCatalog.Hideout hideout, string owner, string? playerOwner)
    {
        lock (_faustusLock)
        {
            try
            {
                if (File.Exists(FaustusFile) && JsonNode.Parse(File.ReadAllText(FaustusFile)) is JsonObject cells
                    && cells[FaustusKey(hideout.AreaHash16, owner)] is JsonArray { Count: 2 } c)
                    return ((int)c[0]!, (int)c[1]!);
            }
            catch (Exception e) when (e is IOException or JsonException or InvalidOperationException) { mod.Log($"{FaustusFile}: {e.Message}"); }
        }
        try
        {
            if (HideoutCatalog.Default is not { } fallback) return null;
            var saved = playerOwner is null ? null : CharacterSaves.Load(playerOwner)?.HideoutPlacements?.GetValueOrDefault(hideout.AreaId);
            var scene = HideoutEditing.Apply(HideoutScene.Build(hideout, fallback, null), saved);
            return scene.Npcs.FirstOrDefault(n => n.Id.Contains("Faustus", StringComparison.Ordinal)) is { } f ? (f.X, f.Y) : null;
        }
        catch (Exception e) when (e is InvalidOperationException or IOException) { mod.Log($"Faustus in {hideout.Name}: {e.Message}"); return null; }
    }

    void RememberFaustus(ushort area, string owner, (int X, int Y) at)
    {
        lock (_faustusLock)
        {
            try
            {
                var cells = File.Exists(FaustusFile) && JsonNode.Parse(File.ReadAllText(FaustusFile)) is JsonObject o ? o : new JsonObject();
                string key = FaustusKey(area, owner);
                if (cells[key] is JsonArray { Count: 2 } c && (int)c[0]! == at.X && (int)c[1]! == at.Y) return;
                cells[key] = new JsonArray(at.X, at.Y);
                Directory.CreateDirectory(Path.GetDirectoryName(FaustusFile)!);
                File.WriteAllText(FaustusFile, cells.ToJsonString());
            }
            catch (Exception e) when (e is IOException or JsonException or InvalidOperationException) { mod.Log($"{FaustusFile}: {e.Message}"); }
        }
    }

    sealed record Tab(string Name, int Colour, List<(InventoryItem Placed, Entry Entry)> Items);

    /// <summary>A simulated merchant's offers from LE.trade, built into game items from their /item_give specs.</summary>
    async Task<List<Tab>?> MarketTabs(Visit visit, string buyer)
    {
        JsonObject? window;
        // ?buyer: an offer reserved for this buyer (Travel to Hideout) shows; one reserved for someone else does not.
        try { window = await Http.GetFromJsonAsync<JsonObject>($"http://127.0.0.1:{port()}/api/le/game/merchant/{Uri.EscapeDataString(visit.Owner)}?buyer={Uri.EscapeDataString(buyer)}"); }
        catch (Exception e) when (e is HttpRequestException or TaskCanceledException or JsonException) { mod.Log($"merchant {visit.Owner}: {e.Message}"); return null; }
        if (window?["tabs"] is not JsonArray tabs) return null;
        var result = new List<Tab>();
        var random = new Random();
        foreach (var t in tabs.OfType<JsonObject>())
        {
            var items = new List<(InventoryItem, Entry)>();
            foreach (var o in (t["items"] as JsonArray ?? []).OfType<JsonObject>())
            {
                if (o["spec"] is not JsonObject spec || o["price"] is not JsonObject price) continue;
                int amount = (int?)price["amount"] ?? 0;
                string currency = (string?)price["currency"] ?? "";
                if (amount <= 0 || notes.MetadataOf(currency) is not { } metadata) continue;
                var give = (JsonObject)spec.DeepClone();
                string? uniqueName = (string?)give["unique"];
                give.Remove("unique");
                var item = ItemCrafter.Build(Program.Items, Rolls, give.ToJsonString(), (int?)spec["itemLevel"] ?? 84, random, out string? error);
                if (item is null) { mod.Log($"merchant {visit.Owner}: {(string?)o["name"]} not built: {error}"); continue; }
                // The crafter knows no unique names: take the unique's name word and art from LocalExile's own unique (the
                // mods and values stay LE.trade's, so the item is the one listed).
                if (uniqueName is not null)
                {
                    if (global::Game.Uniques.Create(uniqueName, random) is { } unique)
                        item = item with { Rarity = ItemRarity.Unique, NameWords = unique.NameWords, VisualIdentity = unique.VisualIdentity };
                    else mod.Log($"merchant {visit.Owner}: no unique \"{uniqueName}\" in LocalExile's data: shown without its name");
                }
                item = item with { Price = [(InstanceEntities.ObjectTypeHash(metadata), (uint)amount)] };
                uint id = Interlocked.Increment(ref _nextItemId);
                items.Add((new InventoryItem(id, (byte)((int?)o["x"] ?? 0), (byte)((int?)o["y"] ?? 0), item),
                    new Entry("market", (string?)o["name"] ?? "item", amount, currency, (string?)o["offerId"], null, null, -1, 0, null, visit.Owner)));
            }
            if (items.Count > 0) result.Add(new Tab((string?)t["name"] ?? "Merchant Tab", 0, items));
        }
        return result;
    }

    /// <summary>A player's Merchant Tabs as they lie in the game, with each priced item at its Price Note.</summary>
    List<Tab>? PlayerTabs(Visit visit)
    {
        var (account, league) = visit.Account is { } a ? (a, visit.League ?? "") : AccountOf(visit.Owner);
        if (account is null) return null;
        AccountStash trade;
        try { trade = AccountStash.ForTrade(account, Program.Items, league.Length == 0 ? null : league); }
        catch (InvalidOperationException) { return null; }
        var result = new List<Tab>();
        foreach (var t in trade.Records(null).Where(t => !t.Hidden).OrderBy(t => t.Position))
        {
            var items = new List<(InventoryItem, Entry)>();
            foreach (var placed in trade.Inventory(t.Index).Items)
            {
                if (notes.Parse(placed.Item.Note) is not { } price || notes.MetadataOf(price.Currency) is not { } metadata) continue;
                var forSale = placed with { Item = placed.Item with { Price = [(InstanceEntities.ObjectTypeHash(metadata), (uint)price.Amount)] } };
                items.Add((forSale, new Entry("player", MerchantSales.NameOf(placed.Item), price.Amount, price.Currency, null,
                    account, league, t.Index, placed.Id, placed.Item.Note, visit.Owner)));
            }
            result.Add(new Tab(t.Name, unchecked((int)(0xff000000u | (uint)t.R << 16 | (uint)t.G << 8 | t.B)), items));
        }
        return result.Any(t => t.Items.Count > 0) ? result : null;
    }

    /// <summary>The account and league of a character, from the Merchant Tab snapshots the mod wrote.</summary>
    static (string? Account, string League) AccountOf(string character)
    {
        try
        {
            foreach (string file in Directory.EnumerateFiles(MerchantShops.Folder, "*.json"))
                if (JsonNode.Parse(File.ReadAllText(file)) is JsonObject s && string.Equals((string?)s["character"], character, StringComparison.OrdinalIgnoreCase))
                    return ((string?)s["account"], (string?)s["league"] ?? "");
        }
        catch (Exception e) when (e is IOException or JsonException or UnauthorizedAccessException) { }
        return (null, "");
    }

    // ---- The purchase ----
    // LocalExile's Vendors module answers every buy message itself (C→S 0x88 / 0x8a, modules before mods), so the purchase is
    // its own: native payment (inventory, then stash) and the item into the cell asked for. The window's offers are made
    // finite (a vendor stock of our own, VendorStock.State under StockKey), so a bought one also leaves the window. On the
    // buyer's next tick this class sees which offers are gone and carries out the seller's side.

    const string StockKey = "le-trade.window";

    /// <summary>Makes the window's offers finite: one unsold token each in the buyer's vendor stock (VendorStock.Consume).</summary>
    static Dictionary<uint, Guid> Finite(Player player, IEnumerable<InventoryItem> items)
    {
        var tokens = items.ToDictionary(i => i.Id, _ => Guid.NewGuid());
        var state = new VendorStock.State(0, [.. items.Select(i => new VendorStock.Entry(tokens[i.Id], int.MaxValue, CharacterSaves.ToSaved(i.Item, Program.Items.Mods)))]);
        CharacterSaves.ChangeModuleData(CharacterName(player), StockKey, _ => JsonSerializer.Serialize(state));
        return tokens;
    }

    /// <summary>Tick: offers that left one of the buyer's windows were bought (the Vendors module removes a finite offer only
    /// after the purchase went through). Their seller's side follows.</summary>
    async Task CheckBought(Player player)
    {
        if (player.Shop is not { } shop || !_windows.TryGetValue(shop, out var entries)) return;
        foreach (var (id, entry) in entries.ToList())
        {
            if (shop.Items.ContainsKey(id)) continue;
            entries.Remove(id);
            await Bought(player, entry);
        }
    }

    async Task Bought(Player player, Entry entry)
    {
        var me = PlayerOf(player);
        string buyer = CharacterName(player);
        string priceText = $"{entry.Amount} {notes.TextOf(entry.Currency)}";
        if (entry.Kind == "market")
        {
            if (await Post("/api/le/game/complete", new { offerId = entry.OfferId, buyer }) is { } failed)
                mod.Log($"LE.trade did not take the sale of {entry.Name} to {buyer}: {failed} (the item was bought already)");
        }
        else
        {
            var sellerTab = AccountStash.ForTrade(entry.Account!, Program.Items, entry.League!.Length == 0 ? null : entry.League);
            var now = sellerTab.Inventory(entry.SellerTab).Items.FirstOrDefault(i => i.Id == entry.SellerItemId);
            if (now is not null && string.Equals(now.Item.Note, entry.Note, StringComparison.Ordinal)
                && sellerTab.Take(entry.SellerTab, entry.SellerItemId) is { } taken && notes.MetadataOf(entry.Currency) is { } metadata)
                sales.Credit(sellerTab, entry.Account!, entry.League!, entry.SellerTab, taken, entry.Amount, entry.Currency, InstanceEntities.ObjectTypeHash(metadata), buyer);
            else mod.Log($"{buyer} bought {entry.Name}, but it had left {entry.Seller}'s Merchant Tab or changed its price meanwhile");
        }
        await me.Tell($"You bought {entry.Name} from {entry.Seller} for {priceText}. \"Leave Hideout\" takes you home.");
        mod.Log($"{buyer} bought {entry.Name} from {entry.Seller} for {priceText}");
    }

    /// <summary>A call to LE.trade's game API; null when it went through, else the reason (shown to the buyer).</summary>
    async Task<string?> Post(string path, object body)
    {
        try
        {
            using var r = await Http.PostAsJsonAsync($"http://127.0.0.1:{port()}{path}", body);
            if (r.IsSuccessStatusCode) return null;
            var error = await r.Content.ReadFromJsonAsync<JsonObject>();
            return (string?)error?["error"] ?? $"LE.trade answered {(int)r.StatusCode}";
        }
        catch (Exception e) when (e is HttpRequestException or TaskCanceledException or JsonException) { return $"LE.trade is not reachable ({e.Message})"; }
    }
}

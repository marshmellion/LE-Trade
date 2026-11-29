using System.Collections.Concurrent;
using System.Globalization;
using System.Text.Json;
using System.Text.Json.Nodes;
using GameServer.Core.Protocol.Instance;
using GameServer.Modding;

namespace LeTrade.Bridge;

/// <summary>
/// ASYNC-TRADE.md phase B: LE.trade sold a Merchant Tab Listing (a simulated buyer took it). The sale is carried out on the
/// account's Merchant Tab with LocalExile's own async-trade storage (ADR 0005): the item leaves the tab, the price goes to
/// the Earnings in the Price Note's currency, and the sale enters the Sales History. That works while the seller is offline
/// (the stash is the account's, not the connection's). What the seller's client must see (the tab change, the history line,
/// the new Earnings, "… has sold for …") waits in <c>data/mods/le-trade-bridge/notices/</c> and goes out on that character's own tick,
/// at once when online, else at the next login.
/// </summary>
sealed class MerchantSales(IModContext mod, PriceNotes notes)
{
    static readonly string NoticeFolder = Path.Combine("data", "mods", "le-trade-bridge", "notices");
    readonly ConcurrentDictionary<string, Lock> _noticeLocks = new(StringComparer.OrdinalIgnoreCase);

    /// <summary>One sale to tell the seller's client about.</summary>
    sealed record Notice(int Tab, uint ItemId, string ItemName, string Price, ulong Timestamp, uint CurrencyHash, uint Amount);

    /// <summary>
    /// The "sold" request: <c>{account, league, itemId, note, price: {amount, currency}, buyer?}</c>. Answers ok when the item
    /// was taken and paid; "gone" when it is no longer in the tab or its note changed (LE.trade then drops or re-prices the
    /// Listing from the next snapshot). Runs on the request thread: the stash's own lock keeps it consistent with the game.
    /// </summary>
    public (bool Ok, string Message, JsonObject? Data) Sell(JsonObject request)
    {
        string account = (string?)request["account"] ?? "";
        string league = (string?)request["league"] ?? "";
        string note = (string?)request["note"] ?? "";
        string buyer = (string?)request["buyer"] ?? "a buyer";
        if (account.Length == 0 || (uint?)request["itemId"] is not uint itemId) return (false, "account and itemId are required", null);
        if (request["price"] is not JsonObject price || (int?)price["amount"] is not int amount || amount <= 0 || (string?)price["currency"] is not { } currency)
            return (false, "price {amount, currency} is required", null);
        if (notes.MetadataOf(currency) is not { } metadata) return (false, $"unknown currency {currency}", null);
        uint currencyHash = InstanceEntities.ObjectTypeHash(metadata);

        AccountStash trade;
        try { trade = AccountStash.ForTrade(account, Program.Items, league.Length == 0 ? null : league); }
        catch (InvalidOperationException e) { return (false, e.Message, null); }
        if (trade.Find(itemId) is not (int tab, var placed)) return (false, "gone: the item is no longer in the Merchant Tab", new JsonObject { ["code"] = "gone" });
        if (!string.Equals(placed.Item.Note?.Trim(), note.Trim(), StringComparison.Ordinal))
            return (false, $"gone: its price changed (\"{placed.Item.Note}\")", new JsonObject { ["code"] = "gone" });
        if (trade.Take(tab, itemId) is not { } taken) return (false, "gone: the item could not be taken", new JsonObject { ["code"] = "gone" });

        var (itemName, now) = Credit(trade, account, league, tab, taken, amount, currency, currencyHash, buyer);
        return (true, $"{itemName} has sold for {amount} {notes.TextOf(currency)}.", new JsonObject { ["item"] = itemName, ["timestamp"] = now });
    }

    /// <summary>The seller's side of a sale whose item has left the Merchant Tab: Earnings in the price's currency, the Sales
    /// History, and the notice for the seller's client. Shared by simulated buyers ("sold") and players buying in game.</summary>
    public (string ItemName, ulong Timestamp) Credit(AccountStash trade, string account, string league, int tab, InventoryItem taken,
        int amount, string currency, uint currencyHash, string buyer)
    {
        ulong now = (ulong)DateTimeOffset.UtcNow.ToUnixTimeSeconds();
        trade.AddTradeEarnings(currencyHash, (uint)amount);
        trade.RecordTradeSale(now, currencyHash, (uint)amount, sold: true, taken.Item);
        string itemName = NameOf(taken.Item);
        string priceText = $"{amount} {notes.TextOf(currency)}";
        Queue($"{account}@{league}", new Notice(tab, taken.Id, itemName, priceText, now, currencyHash, (uint)amount));
        mod.Log($"sold {itemName} from the Merchant Tab of {account}@{league} for {priceText} to {buyer}");
        return (itemName, now);
    }

    public static string NameOf(Item item)
    {
        string? name = item.NameWords.Count > 0 ? Rolls.NameOf(item.NameWords) : null;
        string? type = Program.Items.ByHash(item.TypeHash)?.Name;
        return string.Join(" ", new[] { name, type }.Where(s => !string.IsNullOrEmpty(s)));
    }

    /// <summary>Tells the character's client about its sales (on its own tick): the tab loses the item, the Sales History
    /// gets the line, the Earnings show the new balance, and the chat says what sold.</summary>
    public async Task Deliver(Player player, AccountStash trade, string key)
    {
        string file = Path.Combine(NoticeFolder, MerchantShops.FileName(key));
        if (!File.Exists(file)) return;
        List<Notice> pending;
        lock (LockOf(key))
        {
            try
            {
                pending = JsonSerializer.Deserialize<List<Notice>>(File.ReadAllText(file)) ?? [];
                File.Delete(file);
            }
            catch (Exception e) when (e is IOException or JsonException or UnauthorizedAccessException) { return; }
        }
        if (pending.Count == 0) return;
        var me = PlayerOf(player);
        foreach (var n in pending)
        {
            if (n.Tab >= 0 && n.Tab < trade.Count)
                await SendTabChange(player, trade, n.Tab, [n.ItemId], [], $"le-trade-bridge: {n.ItemName} sold, leaves Merchant Tab {n.Tab}");
            await me.Tell($"{n.ItemName} has sold for {n.Price}.");
        }
        // The history and the balance as they are now (the client keeps its own copy of the history once loaded).
        var catalog = ItemsFor(player);
        var entries = new List<InstanceAsyncTrade.SaleEntry>();
        foreach (var saved in trade.TradeSaleHistory().Where(s => pending.Any(n => n.Timestamp == s.Timestamp && n.CurrencyHash == s.CurrencyTypeHash)))
        {
            try { entries.Add(new(saved.Timestamp, saved.CurrencyTypeHash, saved.CurrencyAmount, saved.Sold, CharacterSaves.FromSaved(saved.Item, catalog).Payload())); }
            catch (UnknownSavedItemException) { }
        }
        if (entries.Count > 0) await me.Send(InstanceAsyncTrade.EncodeHistory(entries, isIncremental: true), $"0x02ad async-trade sale(s) pushed: {entries.Count}");
        await me.Send(InstanceAsyncTrade.EncodeEarnings(trade.TradeEarnings()), "0x02ae async-trade earnings after LE.trade sale(s)");
        mod.Log($"told {CharacterName(player)} about {pending.Count} sale(s)");
    }

    void Queue(string key, Notice notice)
    {
        lock (LockOf(key))
        {
            try
            {
                Directory.CreateDirectory(NoticeFolder);
                string file = Path.Combine(NoticeFolder, MerchantShops.FileName(key));
                var list = File.Exists(file) ? JsonSerializer.Deserialize<List<Notice>>(File.ReadAllText(file)) ?? [] : [];
                list.Add(notice);
                string temporary = file + ".tmp";
                File.WriteAllText(temporary, JsonSerializer.Serialize(list));
                File.Move(temporary, file, overwrite: true);
            }
            catch (Exception e) when (e is IOException or JsonException or UnauthorizedAccessException) { mod.Log($"queueing a sale notice for {key} failed: {e.Message}"); }
        }
    }

    Lock LockOf(string key) => _noticeLocks.GetOrAdd(key, _ => new Lock());
}

// Turns one TikFinity "gift" event into what the relay expects. Shared by the web companion and the Node companion.
// TikFinity sends {event: "gift", data: {...}}; field names follow TikTok-Live-Connector. Every field is read
// defensively because TikTok changes payloads without notice.
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.GiftNormalizer = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  function create() {
    var streaks = new Map(); // "user|giftId|group" -> last repeatCount already forwarded

    return function normalize(d) {
      if (!d || typeof d !== 'object') return null;
      var u = d.user || {}, g = d.gift || {}, x = d.extendedGiftInfo || {};
      var user = String(d.uniqueId || u.uniqueId || 'viewer');
      var nick = String(d.nickname || u.nickname || user);
      var giftId = Number(d.giftId != null ? d.giftId : g.gift_id != null ? g.gift_id : g.id) || 0;
      var gift = String(d.giftName || g.name || x.name || (giftId ? 'Gift ' + giftId : ''));
      if (!gift) return null;
      var coins = Number(d.diamondCount != null ? d.diamondCount : g.diamond_count != null ? g.diamond_count : x.diamond_count) || 0;
      var repeat = Math.max(1, Math.floor(Number(d.repeatCount != null ? d.repeatCount : g.repeat_count) || 1));
      var type = d.giftType != null ? d.giftType : g.gift_type;
      var ended = d.repeatEnd === true || d.repeatEnd === 1 || g.repeat_end === 1;
      var count = repeat;

      // Streak gifts (type 1) fire again and again with a growing repeatCount, then once more with repeatEnd.
      // Forward only the increase each time so the game reacts live and nothing is counted twice.
      if (type === 1) {
        var key = user + '|' + giftId + '|' + (d.groupId || g.group_id || '');
        var last = streaks.get(key) || 0;
        count = repeat > last ? repeat - last : (ended ? 0 : repeat);
        if (ended) streaks.delete(key); else streaks.set(key, repeat);
        if (streaks.size > 5000) streaks.clear();
        if (count <= 0) return null;
      }
      var base = d.msgId || d.messageId || (user + '-' + giftId + '-' + Math.floor(Date.now() / 1000));
      return { id: String(base) + ':' + repeat, user: user, nick: nick, gift: gift, giftId: giftId, coins: coins, count: count };
    };
  }
  return { create: create };
});

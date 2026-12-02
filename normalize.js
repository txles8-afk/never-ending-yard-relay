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
  // Free TikTok actions (likes, follows, shares). They reach the game as pseudo-gifts named "#likes", "#follow"
  // and "#share" with 0 coins, so they never count for the teams or leaderboards.
  //   likes:  added up here and sent at most every 2 s as one "#likes" event (likes arrive many times a second;
  //           one event each would eat the relay's rate limit that real gifts need)
  //   follow: one per viewer per companion run (its id is fixed per viewer, so the relay drops repeats too)
  //   share:  one per viewer per minute
  // TikFinity names them like TikTok-Live-Connector: 'like', 'follow', 'share', or 'social' with a displayType.
  function createSocial() {
    var likes = 0, likesSeq = 0, run = Math.random().toString(36).slice(2, 8);
    var followed = new Set(), sharedAt = new Map();
    function who(d) {
      var u = (d && d.user) || {};
      var user = String((d && d.uniqueId) || u.uniqueId || 'viewer');
      return { user: user, nick: String((d && d.nickname) || u.nickname || user) };
    }
    function kindOf(event, d) {
      if (event === 'like' || event === 'follow' || event === 'share') return event;
      if (event === 'social') {
        var t = String((d && (d.displayType || (d.common && d.common.displayText && d.common.displayText.key))) || '').toLowerCase();
        if (t.indexOf('follow') >= 0) return 'follow';
        if (t.indexOf('share') >= 0) return 'share';
      }
      return null;
    }
    return {
      // returns one event to send now (follow / share), or null; likes are only counted
      take: function (event, d) {
        var kind = kindOf(event, d);
        if (!kind) return null;
        if (kind === 'like') {
          var n = Math.floor(Number(d && d.likeCount) || 1);
          likes += Math.max(1, Math.min(n, 1000));
          return null;
        }
        var w = who(d);
        if (kind === 'follow') {
          if (followed.has(w.user)) return null;
          followed.add(w.user);
          if (followed.size > 20000) followed.clear();
          return { id: 'follow:' + w.user, user: w.user, nick: w.nick, gift: '#follow', giftId: 0, coins: 0, count: 1 };
        }
        var now = Date.now(), last = sharedAt.get(w.user) || 0;
        if (now - last < 60000) return null;
        sharedAt.set(w.user, now);
        if (sharedAt.size > 20000) sharedAt.clear();
        return { id: 'share:' + w.user + ':' + Math.floor(now / 60000), user: w.user, nick: w.nick, gift: '#share', giftId: 0, coins: 0, count: 1 };
      },
      // the likes counted since the last call, as one event (or null)
      likesEvent: function () {
        if (likes <= 0) return null;
        var n = Math.min(likes, 10000);
        likes -= n;
        likesSeq += 1;
        return { id: 'likes:' + run + ':' + likesSeq, user: 'chat', nick: 'Chat', gift: '#likes', giftId: 0, coins: 0, count: n };
      },
    };
  }
  return { create: create, createSocial: createSocial };
});

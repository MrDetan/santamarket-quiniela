// ============================================================================
// SantaMarket — Datos iniciales y generador de quiniela
// Puedes editar DEFAULT_FRIENDS aquí mismo antes de subir a GitHub Pages,
// o usar el botón "Grupo / Resolver" directamente desde la página web.
// ============================================================================

export const DEFAULT_FRIENDS = Object.freeze([
  "Ramsses",
  "Chaomera",
  "Dino",
  "El Gabo",
  "Emmanuel",
  "Yetla",
  "Mati",
  "Ale",
]);

const AVATAR_COLORS = Object.freeze([
  "#2563eb",
  "#10b981",
  "#f59e0b",
  "#ec4899",
  "#8b5cf6",
  "#06b6d4",
  "#ef4444",
  "#84cc16",
  "#f97316",
  "#14b8a6",
]);

export function getInitials(name) {
  return name
    .trim()
    .split(/\s+/)
    .slice(0, 2)
    .map((w) => w[0]?.toUpperCase() || "")
    .join("");
}

export function createFreshState(
  friends = DEFAULT_FRIENDS,
  initialBalance = 100,
  liquidity = 100,
  withDemoActivity = false
) {
  const cleanFriends = friends
    .map((f) => f.trim())
    .filter((f, idx, arr) => f.length > 0 && arr.indexOf(f) === idx);

  // Probabilidad matemática justa para intercambio secreto: 1 / (N - 1) ≈ 16.7%
  // Así las (N - 1) opciones de cada persona suman 100% y no hay arbitraje gratis.
  const baseProb = 1 / Math.max(2, cleanFriends.length - 1);

  const users = {};
  cleanFriends.forEach((name, idx) => {
    users[name] = {
      name,
      color: AVATAR_COLORS[idx % AVATAR_COLORS.length],
      cash: initialBalance,
      initialBalance,
      positions: {}, // marketId -> { yesShares, noShares, costBasisYes, costBasisNo }
    };
  });

  const markets = [];
  const now = Date.now();

  cleanFriends.forEach((giver, gIdx) => {
    cleanFriends.forEach((receiver, rIdx) => {
      if (giver === receiver) return;
      const id = `${giver}->${receiver}`;

      // Slight deterministic variation in demo mode so charts look realistic
      let prob = baseProb;
      if (withDemoActivity) {
        const seed = ((gIdx * 7 + rIdx * 13) % 19) - 9; // -9..+9
        prob = Math.min(0.68, Math.max(0.07, baseProb + seed * 0.022));
      }

      // In CPMM: priceYes = noPool / (yesPool + noPool)
      // Set yesPool + noPool = 2 * liquidity
      const totalPool = liquidity * 2;
      const noPool = totalPool * prob;
      const yesPool = totalPool * (1 - prob);

      const history = [];
      const points = 16;
      let cursorProb = baseProb;
      for (let i = points; i >= 1; i--) {
        const t = now - i * 3600 * 1000 * 2;
        if (withDemoActivity) {
          const wave = Math.sin(i * 0.7 + gIdx + rIdx) * 0.035;
          const targetMix = (points - i) / points;
          cursorProb = Math.min(
            0.85,
            Math.max(0.05, baseProb * (1 - targetMix) + prob * targetMix + wave)
          );
        } else {
          cursorProb = baseProb;
        }
        history.push({ t, p: Number(cursorProb.toFixed(4)) });
      }
      history.push({ t: now, p: Number(prob.toFixed(4)) });

      markets.push({
        id,
        giver,
        receiver,
        yesPool,
        noPool,
        volume: withDemoActivity ? Math.round((Math.abs(prob - baseProb) * 1400) + 40) : 0,
        resolved: null, // null | "YES" | "NO"
        history,
      });
    });
  });

  const trades = [];

  if (withDemoActivity && cleanFriends.length >= 4) {
    // Seed a few realistic demo positions & trades
    const sampleTrades = [
      { trader: cleanFriends[0], marketIdx: 1, side: "YES", amount: 65 },
      { trader: cleanFriends[1], marketIdx: 0, side: "NO", amount: 50 },
      { trader: cleanFriends[2], marketIdx: 3, side: "YES", amount: 90 },
      { trader: cleanFriends[3], marketIdx: 2, side: "YES", amount: 45 },
      { trader: cleanFriends[4] || cleanFriends[0], marketIdx: 5, side: "NO", amount: 75 },
    ];

    sampleTrades.forEach((st, idx) => {
      const m = markets[st.marketIdx % markets.length];
      const u = users[st.trader];
      if (!m || !u) return;
      const price = m.noPool / (m.yesPool + m.noPool);
      const effectivePrice = st.side === "YES" ? price : 1 - price;
      const shares = st.amount / Math.max(0.05, effectivePrice);
      u.cash = Number((u.cash - st.amount).toFixed(2));
      if (!u.positions[m.id]) {
        u.positions[m.id] = { yesShares: 0, noShares: 0, costBasisYes: 0, costBasisNo: 0 };
      }
      if (st.side === "YES") {
        u.positions[m.id].yesShares += shares;
        u.positions[m.id].costBasisYes += st.amount;
      } else {
        u.positions[m.id].noShares += shares;
        u.positions[m.id].costBasisNo += st.amount;
      }
      trades.unshift({
        id: `demo-${idx}`,
        t: now - (idx + 1) * 1800 * 1000,
        trader: st.trader,
        marketId: m.id,
        action: "BUY",
        side: st.side,
        amount: st.amount,
        shares: Number(shares.toFixed(2)),
        price: Number(effectivePrice.toFixed(4)),
      });
    });
  }

  return {
    version: 1,
    friends: cleanFriends,
    initialBalance,
    liquidity,
    activeTrader: cleanFriends[0] || "",
    users,
    markets,
    trades,
  };
}

// ============================================================================
// SantaMarket — Módulo privado (sin variables globales expuestas en consola)
// ============================================================================
import { initializeApp } from "https://www.gstatic.com/firebasejs/11.1.0/firebase-app.js";
import { getFirestore, doc, onSnapshot, setDoc, runTransaction } from "https://www.gstatic.com/firebasejs/11.1.0/firebase-firestore.js";
import { DEFAULT_FRIENDS, getInitials, createFreshState } from "./data.js";

const firebaseConfig = Object.freeze({
  projectId: "santamarket-quiniela-2026",
  appId: "1:1744436139:web:acea91665b265cf92170ee",
  storageBucket: "santamarket-quiniela-2026.firebasestorage.app",
  apiKey: "AIzaSyBAlRZFgZiMVT4qpCyCiSK-cwBaMwC1bGs",
  authDomain: "santamarket-quiniela-2026.firebaseapp.com",
  messagingSenderId: "1744436139",
});

const fbApp = initializeApp(firebaseConfig);
const db = getFirestore(fbApp);
const roomRef = doc(db, "rooms", "santamarket-2026");

function buildCloudPayload(st) {
  return {
    version: st.version || 1,
    friends: st.friends,
    initialBalance: st.initialBalance,
    liquidity: st.liquidity,
    markets: (st.markets || []).map((m) => ({
      ...m,
      history: Array.isArray(m.history) ? m.history.slice(-120) : [],
    })),
    users: st.users,
    trades: (st.trades || []).slice(0, 450),
    updatedAt: Date.now(),
  };
}

const SantaCloud = {
  async save(st) {
    await setDoc(roomRef, buildCloudPayload(st));
  },
  async transact(mutator) {
    return runTransaction(db, async (tx) => {
      const snap = await tx.get(roomRef);
      const base = snap.exists() ? snap.data() : structuredClone(state);
      const result = mutator(base);
      if (!result || !result.ok) {
        return result || { ok: false, error: "Operación cancelada." };
      }
      const nextPayload = buildCloudPayload(base);
      // Asegurar monotonicidad en updatedAt para la regla de Firestore
      if (snap.exists() && typeof snap.data().updatedAt === "number" && nextPayload.updatedAt <= snap.data().updatedAt) {
        nextPayload.updatedAt = snap.data().updatedAt + 1;
      }
      tx.set(roomRef, nextPayload);
      return { ok: true, state: nextPayload, message: result.message };
    });
  },
  subscribe(onRemote, getFallbackState) {
    return onSnapshot(
      roomRef,
      async (snap) => {
        const badge = document.getElementById("liveSyncBadge");
        if (badge) {
          badge.textContent = "● En vivo";
          badge.style.color = "#10b981";
        }
        if (!snap.exists()) {
          await this.save(getFallbackState());
          return;
        }
        onRemote(snap.data());
      },
      (err) => {
        console.warn("Firestore sync error:", err);
        const badge = document.getElementById("liveSyncBadge");
        if (badge) {
          badge.textContent = "● Modo local";
          badge.style.color = "#f59e0b";
        }
      }
    );
  },
};

const STORAGE_KEY = "santamarket_state_v5";
const BACKUP_STORAGE_KEY = "santamarket_backups_v1";
const LOCKED_TRADER_KEY = "santamarket_locked_trader_v4";
const LOCKED_RECIPIENT_KEY = "santamarket_locked_recipient_v4";
const RESULTS_TARGET_MS = new Date("2026-12-06T21:00:00-07:00").getTime();
const RESULTS_AUTO_SHOWN_KEY = "santamarket_results_shown_v4";
const ADMIN_PASS_SHA256 = "c909df496a0ae6f1b006e8e9048d61398d2c9ac8db6acd1417bc0ba3a6406b6b";
let lockedTraderMemory = null;
let lockedRecipientMemory = null;

let state = loadInitialState();
let currentView = "markets";
let statusFilter = "all";
let currentModalMarketId = null;
let tradeMode = "buy"; // "buy" | "sell"
let tradeSide = "YES"; // "YES" | "NO"
let detailTimeframe = "all";

// Chart instances
let featuredChartInstance = null;
let topPairsChartInstance = null;
let detailChartInstance = null;
let leaderboardChartInstance = null;

// ----------------------------------------------------------------------------
// Persistencia y Sincronización
// ----------------------------------------------------------------------------
function loadInitialState() {
  // 1. Revisar si viene un estado compartido en el hash de la URL (#state=...)
  try {
    if (window.location.hash.startsWith("#state=")) {
      const encoded = window.location.hash.slice(7);
      const json = decodeURIComponent(escape(atob(encoded)));
      const parsed = JSON.parse(json);
      if (parsed && Array.isArray(parsed.markets) && parsed.users) {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(parsed));
        history.replaceState(null, "", window.location.pathname + window.location.search);
        return parsed;
      }
    }
  } catch (e) {
    console.warn("No se pudo leer el estado de la URL:", e);
  }

  // 2. Revisar localStorage
  try {
    const saved = localStorage.getItem(STORAGE_KEY);
    if (saved) {
      const parsed = JSON.parse(saved);
      if (parsed && Array.isArray(parsed.markets) && parsed.users) {
        return parsed;
      }
    }
  } catch (e) {
    console.warn("Error leyendo localStorage:", e);
  }

  // 3. Estado inicial limpio: $100 pesos por persona, liquidez $100 y probabilidad justa 1/6
  return createFreshState(DEFAULT_FRIENDS, 100, 100, false);
}

function saveState(pushToCloud = true) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
  } catch (e) {
    console.warn("No se pudo guardar en localStorage:", e);
  }
  if (pushToCloud) {
    SantaCloud.save(state).catch((err) => {
      console.warn("Error al sincronizar con Firestore:", err);
    });
  }
}

// ----------------------------------------------------------------------------
// Motor AMM (Constant Product Market Maker)
// ----------------------------------------------------------------------------
function getMarketProb(m) {
  if (m.resolved === "YES") return 1;
  if (m.resolved === "NO") return 0;
  const total = m.yesPool + m.noPool;
  return total > 0 ? m.noPool / total : 0.5;
}

function getMarketDelta(m) {
  if (!m.history || m.history.length < 2) return 0;
  const first = m.history[0].p;
  const current = getMarketProb(m);
  return current - first;
}

function calcBuySimulation(m, side, amount) {
  if (!amount || amount <= 0 || m.resolved) {
    return { shares: 0, avgPrice: 0, newProb: getMarketProb(m), payout: 0 };
  }
  const k = m.yesPool * m.noPool;
  let newYes = m.yesPool;
  let newNo = m.noPool;
  let shares = 0;

  if (side === "YES") {
    newNo = m.noPool + amount;
    newYes = k / newNo;
    shares = amount + (m.yesPool - newYes);
  } else {
    newYes = m.yesPool + amount;
    newNo = k / newYes;
    shares = amount + (m.noPool - newNo);
  }

  const newProb = newNo / (newYes + newNo);
  const avgPrice = shares > 0 ? amount / shares : 0;
  return {
    shares,
    avgPrice,
    newProb,
    newYes,
    newNo,
    payout: shares,
  };
}

function calcSellSimulation(m, side, sharesToSell) {
  if (!sharesToSell || sharesToSell <= 0 || m.resolved) {
    return { proceeds: 0, avgPrice: 0, newProb: getMarketProb(m) };
  }
  let proceeds = 0;
  let newYes = m.yesPool;
  let newNo = m.noPool;

  if (side === "YES") {
    const B = m.yesPool + sharesToSell + m.noPool;
    const C = sharesToSell * m.noPool;
    const disc = Math.max(0, B * B - 4 * C);
    proceeds = (B - Math.sqrt(disc)) / 2;
    newYes = m.yesPool + sharesToSell - proceeds;
    newNo = m.noPool - proceeds;
  } else {
    const B = m.noPool + sharesToSell + m.yesPool;
    const C = sharesToSell * m.yesPool;
    const disc = Math.max(0, B * B - 4 * C);
    proceeds = (B - Math.sqrt(disc)) / 2;
    newNo = m.noPool + sharesToSell - proceeds;
    newYes = m.yesPool - proceeds;
  }

  const newProb = newNo / (newYes + newNo);
  const avgPrice = sharesToSell > 0 ? proceeds / sharesToSell : 0;
  return { proceeds, avgPrice, newProb, newYes, newNo };
}

function getLockedRecipient() {
  if (lockedRecipientMemory && state.friends.includes(lockedRecipientMemory)) {
    return lockedRecipientMemory;
  }
  try {
    const rec = localStorage.getItem(LOCKED_RECIPIENT_KEY);
    if (rec && state.friends.includes(rec)) {
      lockedRecipientMemory = rec;
      return rec;
    }
  } catch {}
  return null;
}

function getMarketBlockReason(m, traderName) {
  if (!m || !traderName) return null;
  if (m.giver === traderName) {
    return "No puedes apostar en tus propias parejas porque ya sabes a quién le regalas.";
  }
  const rec = traderName === state.activeTrader ? getLockedRecipient() : null;
  if (rec && m.receiver === rec) {
    return "No puedes apostar en quién le regala a tu persona porque ya sabes que eres tú.";
  }
  return null;
}

function applyTradeToState(targetState, traderName, marketId, side, mode, rawInput) {
  const m = targetState.markets.find((x) => x.id === marketId);
  const user = targetState.users[traderName];
  if (!m || !user) return { ok: false, error: "Mercado o usuario no encontrado." };
  if (m.resolved) return { ok: false, error: "Este mercado ya fue resuelto." };
  const blockReason = getMarketBlockReason(m, traderName);
  if (blockReason) {
    return { ok: false, error: blockReason };
  }

  if (!user.positions) user.positions = {};
  if (!user.positions[m.id]) {
    user.positions[m.id] = { yesShares: 0, noShares: 0, costBasisYes: 0, costBasisNo: 0 };
  }
  const pos = user.positions[m.id];

  if (mode === "buy") {
    const amount = Number(rawInput);
    if (!Number.isFinite(amount) || amount <= 0) {
      return { ok: false, error: "Ingresa un monto válido mayor a $0." };
    }
    if (amount > user.cash + 0.001) {
      return { ok: false, error: "Saldo insuficiente." };
    }
    const sim = calcBuySimulation(m, side, amount);
    user.cash = Number((user.cash - amount).toFixed(2));
    m.yesPool = sim.newYes;
    m.noPool = sim.newNo;
    m.volume = Number((m.volume + amount).toFixed(2));

    if (side === "YES") {
      pos.yesShares += sim.shares;
      pos.costBasisYes += amount;
    } else {
      pos.noShares += sim.shares;
      pos.costBasisNo += amount;
    }

    const newP = getMarketProb(m);
    m.history.push({ t: Date.now(), p: Number(newP.toFixed(4)) });

    targetState.trades.unshift({
      id: `t-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      t: Date.now(),
      trader: user.name,
      marketId: m.id,
      action: "BUY",
      side,
      amount: Number(amount.toFixed(2)),
      shares: Number(sim.shares.toFixed(2)),
      price: Number(sim.avgPrice.toFixed(4)),
    });

    return {
      ok: true,
      message: `Compraste ${sim.shares.toFixed(1)} acciones ${side === "YES" ? "SÍ" : "NO"} en ${m.giver} → ${m.receiver}`,
    };
  }

  const sharesToSell = Number(rawInput);
  const owned = side === "YES" ? pos.yesShares : pos.noShares;
  if (!Number.isFinite(sharesToSell) || sharesToSell <= 0) {
    return { ok: false, error: "Ingresa una cantidad válida de acciones." };
  }
  if (sharesToSell > owned + 0.01) {
    return { ok: false, error: "No tienes suficientes acciones para vender." };
  }
  const clampedShares = Math.min(sharesToSell, owned);
  const sim = calcSellSimulation(m, side, clampedShares);
  user.cash = Number((user.cash + sim.proceeds).toFixed(2));
  m.yesPool = sim.newYes;
  m.noPool = sim.newNo;
  m.volume = Number((m.volume + sim.proceeds).toFixed(2));

  if (side === "YES") {
    const ratio = owned > 0 ? clampedShares / owned : 1;
    pos.costBasisYes = Math.max(0, pos.costBasisYes * (1 - ratio));
    pos.yesShares = Math.max(0, pos.yesShares - clampedShares);
  } else {
    const ratio = owned > 0 ? clampedShares / owned : 1;
    pos.costBasisNo = Math.max(0, pos.costBasisNo * (1 - ratio));
    pos.noShares = Math.max(0, pos.noShares - clampedShares);
  }

  const newP = getMarketProb(m);
  m.history.push({ t: Date.now(), p: Number(newP.toFixed(4)) });

  targetState.trades.unshift({
    id: `t-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    t: Date.now(),
    trader: user.name,
    marketId: m.id,
    action: "SELL",
    side,
    amount: Number(sim.proceeds.toFixed(2)),
    shares: Number(clampedShares.toFixed(2)),
    price: Number(sim.avgPrice.toFixed(4)),
  });

  return {
    ok: true,
    message: `Vendiste ${clampedShares.toFixed(1)} acciones por $${sim.proceeds.toFixed(2)}`,
  };
}

async function executeTrade(marketId, side, mode, rawInput) {
  const traderName = state.activeTrader;
  const execBtn = document.getElementById("executeTradeBtn");
  if (execBtn) execBtn.disabled = true;

  try {
    const txRes = await SantaCloud.transact((remoteState) =>
      applyTradeToState(remoteState, traderName, marketId, side, mode, rawInput)
    );
    if (!txRes.ok) {
      showToast(txRes.error, true);
      return false;
    }
    state = { ...txRes.state, activeTrader: traderName };
    saveState(false);
    showToast(txRes.message);
  } catch (err) {
    console.error("Transacción en Firestore falló:", err);
    showToast("No se pudo guardar en la nube. Recarga la página e intenta de nuevo.", true);
    return false;
  } finally {
    if (execBtn) execBtn.disabled = false;
  }

  renderAll();
  if (currentModalMarketId === marketId) {
    renderMarketModal(marketId);
  }
  return true;
}

// ----------------------------------------------------------------------------
// Cálculos de Portafolio
// ----------------------------------------------------------------------------
function getUserPortfolioStats(user) {
  let positionsValue = 0;
  const openPositions = [];

  for (const [marketId, pos] of Object.entries(user.positions || {})) {
    const m = state.markets.find((x) => x.id === marketId);
    if (!m) continue;
    const probYes = getMarketProb(m);
    const probNo = 1 - probYes;

    if (pos.yesShares > 0.01) {
      const value = pos.yesShares * probYes;
      positionsValue += value;
      openPositions.push({
        market: m,
        side: "YES",
        shares: pos.yesShares,
        avgCost: pos.costBasisYes / pos.yesShares,
        currentPrice: probYes,
        value,
        pnl: value - pos.costBasisYes,
      });
    }
    if (pos.noShares > 0.01) {
      const value = pos.noShares * probNo;
      positionsValue += value;
      openPositions.push({
        market: m,
        side: "NO",
        shares: pos.noShares,
        avgCost: pos.costBasisNo / pos.noShares,
        currentPrice: probNo,
        value,
        pnl: value - pos.costBasisNo,
      });
    }
  }

  const totalValue = user.cash + positionsValue;
  const pnl = totalValue - user.initialBalance;
  const roi = user.initialBalance > 0 ? (pnl / user.initialBalance) * 100 : 0;

  return {
    cash: user.cash,
    positionsValue,
    totalValue,
    pnl,
    roi,
    openPositions,
  };
}

// ----------------------------------------------------------------------------
// Formato
// ----------------------------------------------------------------------------
const fmtMoney = (n) =>
  "$" + Number(n).toLocaleString("es-MX", { minimumFractionDigits: 0, maximumFractionDigits: 2 });

const fmtCents = (p) => `${(p * 100).toFixed(1)}¢`;
const fmtPct = (p) => `${Math.round(p * 100)}%`;

function timeAgo(ts) {
  const diff = Math.max(1, Math.floor((Date.now() - ts) / 1000));
  if (diff < 60) return `hace ${diff}s`;
  if (diff < 3600) return `hace ${Math.floor(diff / 60)}m`;
  if (diff < 86400) return `hace ${Math.floor(diff / 3600)}h`;
  return `hace ${Math.floor(diff / 86400)}d`;
}

function getUserColor(name) {
  return state.users[name]?.color || "#2563eb";
}

// ----------------------------------------------------------------------------
// Renderizado General
// ----------------------------------------------------------------------------
function renderAll() {
  renderNavbar();
  renderStatsStrip();
  renderFilterOptions();

  if (currentView === "markets") {
    renderHeroCharts();
    renderMarketsGrid();
  } else if (currentView === "matrix") {
    renderMatrix();
  } else if (currentView === "leaderboard") {
    renderLeaderboard();
  } else if (currentView === "portfolio") {
    renderPortfolio();
  } else if (currentView === "activity") {
    renderActivity();
  }
}

function getLockedTrader() {
  if (lockedTraderMemory && state.friends.includes(lockedTraderMemory)) {
    return lockedTraderMemory;
  }
  try {
    const locked = localStorage.getItem(LOCKED_TRADER_KEY);
    if (locked && state.friends.includes(locked)) {
      lockedTraderMemory = locked;
      return locked;
    }
  } catch {}
  return null;
}

function renderNavbar() {
  const locked = getLockedTrader();
  if (locked) {
    state.activeTrader = locked;
  }

  const select = document.getElementById("activeTraderSelect");
  select.innerHTML = state.friends
    .map((f) => `<option value="${escapeHtml(f)}" ${f === state.activeTrader ? "selected" : ""}>${escapeHtml(f)}</option>`)
    .join("");
  select.disabled = Boolean(locked);
  select.title = locked ? `Perfil bloqueado en este navegador como ${locked}` : "Selecciona tu perfil";

  const user = state.users[state.activeTrader];
  if (user) {
    const stats = getUserPortfolioStats(user);
    document.getElementById("navCash").textContent = fmtMoney(stats.cash);
    document.getElementById("navPortfolio").textContent = fmtMoney(stats.totalValue);
  }
}

function renderStatsStrip() {
  const totalVol = state.markets.reduce((acc, m) => acc + m.volume, 0);
  const openCount = state.markets.filter((m) => !m.resolved).length;
  const resolvedCount = state.markets.length - openCount;

  document.getElementById("statTotalVolume").textContent = fmtMoney(totalVol);
  document.getElementById("statActiveMarkets").textContent = openCount;
  document.getElementById("statResolvedMarkets").textContent = resolvedCount;
}

function renderFilterOptions() {
  const gSel = document.getElementById("filterGiver");
  const rSel = document.getElementById("filterReceiver");
  const prevG = gSel.value;
  const prevR = rSel.value;

  const opts = ['<option value="all">Todos</option>']
    .concat(state.friends.map((f) => `<option value="${escapeHtml(f)}">${escapeHtml(f)}</option>`))
    .join("");

  gSel.innerHTML = opts;
  rSel.innerHTML = opts;

  if (state.friends.includes(prevG)) gSel.value = prevG;
  if (state.friends.includes(prevR)) rSel.value = prevR;
}

// ----------------------------------------------------------------------------
// Vista 1: Mercados + Gráficos Hero
// ----------------------------------------------------------------------------
function renderHeroCharts() {
  if (!state.markets.length) return;
  const featured = [...state.markets].sort((a, b) => b.volume - a.volume)[0];
  const prob = getMarketProb(featured);
  const delta = getMarketDelta(featured);

  document.getElementById("featuredTitle").textContent = `¿${featured.giver} le regala a ${featured.receiver}?`;
  document.getElementById("featuredProb").textContent = fmtPct(prob);

  const deltaEl = document.getElementById("featuredDelta");
  const sign = delta >= 0 ? "+" : "";
  deltaEl.textContent = `${sign}${(delta * 100).toFixed(1)}% periodo`;
  deltaEl.className = `featured-delta mono ${delta >= 0 ? "up" : "down"}`;

  document.getElementById("featuredVol").textContent = fmtMoney(featured.volume);
  document.getElementById("featuredLiq").textContent = fmtMoney((featured.yesPool + featured.noPool) / 2);

  document.getElementById("featuredBuyYes").onclick = () => openMarketModal(featured.id, "YES");
  document.getElementById("featuredBuyNo").onclick = () => openMarketModal(featured.id, "NO");
  document.getElementById("featuredOpenDetail").onclick = () => openMarketModal(featured.id);

  renderLineChart("featuredChart", featured.history, prob >= 0.5 ? "#10b981" : "#3b82f6", (c) => {
    if (featuredChartInstance) featuredChartInstance.destroy();
    featuredChartInstance = c;
  });

  const mobile = window.innerWidth <= 640;
  // Top parejas por probabilidad (5 en móvil para mayor claridad, 7 en escritorio)
  const topPairs = [...state.markets]
    .sort((a, b) => getMarketProb(b) - getMarketProb(a))
    .slice(0, mobile ? 5 : 7);

  const ctx = document.getElementById("topPairsChart").getContext("2d");
  if (topPairsChartInstance) topPairsChartInstance.destroy();
  topPairsChartInstance = new Chart(ctx, {
    type: "bar",
    data: {
      labels: topPairs.map((m) => `${m.giver} → ${m.receiver}`),
      datasets: [
        {
          label: "Probabilidad SÍ (%)",
          data: topPairs.map((m) => Number((getMarketProb(m) * 100).toFixed(1))),
          backgroundColor: topPairs.map((m) =>
            getMarketProb(m) >= 0.4 ? "rgba(16, 185, 129, 0.75)" : "rgba(59, 130, 246, 0.75)"
          ),
          borderRadius: 6,
          barThickness: mobile ? 14 : 18,
        },
      ],
    },
    options: {
      indexAxis: "y",
      responsive: true,
      maintainAspectRatio: false,
      plugins: {
        legend: { display: false },
        tooltip: {
          callbacks: {
            label: (c) => ` ${c.raw}% prob. SÍ`,
          },
        },
      },
      scales: {
        x: {
          min: 0,
          max: 100,
          grid: { color: "rgba(36,48,71,0.5)" },
          ticks: {
            color: "#94a3b8",
            maxTicksLimit: mobile ? 5 : 6,
            font: { size: mobile ? 10 : 11 },
            callback: (v) => `${v}%`,
          },
        },
        y: {
          grid: { display: false },
          ticks: { color: "#e2e8f0", font: { size: mobile ? 11 : 12, weight: "600" } },
        },
      },
    },
  });
}

function renderLineChart(canvasId, history, color, setInstance) {
  const existing = Chart.getChart(canvasId);
  if (existing) existing.destroy();

  const ctx = document.getElementById(canvasId).getContext("2d");
  const grad = ctx.createLinearGradient(0, 0, 0, 220);
  grad.addColorStop(0, color + "44");
  grad.addColorStop(1, color + "00");

  const labels = history.map((pt) => {
    const d = new Date(pt.t);
    return d.toLocaleTimeString("es-MX", { hour: "2-digit", minute: "2-digit" });
  });

  const chart = new Chart(ctx, {
    type: "line",
    data: {
      labels,
      datasets: [
        {
          label: "Probabilidad SÍ",
          data: history.map((pt) => Number((pt.p * 100).toFixed(1))),
          borderColor: color,
          backgroundColor: grad,
          borderWidth: 2.2,
          fill: true,
          tension: 0.32,
          pointRadius: 0,
          pointHoverRadius: 5,
        },
      ],
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      interaction: { mode: "index", intersect: false },
      plugins: {
        legend: { display: false },
        tooltip: {
          callbacks: {
            label: (c) => ` SÍ: ${c.raw}%`,
          },
        },
      },
      scales: {
        x: {
          grid: { display: false },
          ticks: {
            color: "#64748b",
            maxTicksLimit: window.innerWidth <= 640 ? 4 : 6,
            font: { size: window.innerWidth <= 640 ? 10 : 11 },
          },
        },
        y: {
          min: 0,
          max: 100,
          grid: { color: "rgba(36,48,71,0.45)" },
          ticks: {
            color: "#94a3b8",
            maxTicksLimit: window.innerWidth <= 640 ? 5 : 6,
            callback: (v) => `${v}%`,
            font: { size: window.innerWidth <= 640 ? 10 : 11 },
          },
        },
      },
    },
  });
  setInstance(chart);
}

function renderMarketsGrid() {
  const query = document.getElementById("searchInput").value.trim().toLowerCase();
  const giverFilter = document.getElementById("filterGiver").value;
  const receiverFilter = document.getElementById("filterReceiver").value;
  const sortBy = document.getElementById("sortBy").value;

  let list = state.markets.filter((m) => {
    if (statusFilter === "open" && m.resolved) return false;
    if (statusFilter === "resolved" && !m.resolved) return false;
    if (giverFilter !== "all" && m.giver !== giverFilter) return false;
    if (receiverFilter !== "all" && m.receiver !== receiverFilter) return false;
    if (query) {
      const text = `${m.giver} ${m.receiver}`.toLowerCase();
      if (!text.includes(query)) return false;
    }
    return true;
  });

  list.sort((a, b) => {
    if (sortBy === "volume") return b.volume - a.volume;
    if (sortBy === "probDesc") return getMarketProb(b) - getMarketProb(a);
    if (sortBy === "probAsc") return getMarketProb(a) - getMarketProb(b);
    if (sortBy === "movers") return Math.abs(getMarketDelta(b)) - Math.abs(getMarketDelta(a));
    return 0;
  });

  const grid = document.getElementById("marketsGrid");
  if (!list.length) {
    grid.innerHTML = `<div class="table-card" style="padding:32px;text-align:center;grid-column:1/-1;">No hay mercados con esos filtros.</div>`;
    return;
  }

  grid.innerHTML = list
    .map((m) => {
      const p = getMarketProb(m);
      const pct = Math.round(p * 100);
      const yesCents = Math.max(1, Math.min(99, Math.round(p * 100)));
      const noCents = 100 - yesCents;
      const gColor = getUserColor(m.giver);
      const rColor = getUserColor(m.receiver);

      const blockReason = getMarketBlockReason(m, state.activeTrader);
      const isBlocked = Boolean(blockReason);
      const statusBadge = m.resolved
        ? `<span class="tag ${m.resolved === "YES" ? "tag-yes" : "tag-no"}">Resuelto: ${m.resolved === "YES" ? "SÍ" : "NO"}</span>`
        : isBlocked
        ? `<span class="tag tag-gold">Bloqueado (ya sabes)</span>`
        : `<span class="mono">Vol ${fmtMoney(m.volume)}</span>`;

      return `
        <article class="market-card" data-id="${escapeHtml(m.id)}">
          <div class="market-card-top">
            <div class="market-pair">
              <div class="avatar-pair">
                <div class="avatar" style="background:${gColor}">${escapeHtml(getInitials(m.giver))}</div>
                <div class="avatar" style="background:${rColor}">${escapeHtml(getInitials(m.receiver))}</div>
              </div>
              <div class="market-question">¿${escapeHtml(m.giver)} le regala a ${escapeHtml(m.receiver)}?</div>
            </div>
            <div class="market-prob-ring">
              <div class="market-prob-val mono">${pct}%</div>
              <div class="market-prob-sub">prob. SÍ</div>
            </div>
          </div>

          <div class="prob-bar-track">
            <div class="prob-bar-fill" style="width:${pct}%"></div>
          </div>

          <div class="market-quick-actions">
            <button type="button" class="quick-trade-btn yes" data-action="quick-yes" data-id="${escapeHtml(m.id)}" ${(m.resolved || isBlocked) ? "disabled" : ""}>
              <span>SÍ</span>
              <span class="mono">${yesCents}¢</span>
            </button>
            <button type="button" class="quick-trade-btn no" data-action="quick-no" data-id="${escapeHtml(m.id)}" ${(m.resolved || isBlocked) ? "disabled" : ""}>
              <span>NO</span>
              <span class="mono">${noCents}¢</span>
            </button>
          </div>

          <div class="market-card-footer">
            ${statusBadge}
            <span>${m.giver} → ${m.receiver}</span>
          </div>
        </article>
      `;
    })
    .join("");

  grid.querySelectorAll(".market-card").forEach((card) => {
    card.addEventListener("click", (e) => {
      const btn = e.target.closest("button");
      const id = card.dataset.id;
      if (btn) {
        e.stopPropagation();
        const side = btn.dataset.action === "quick-yes" ? "YES" : "NO";
        openMarketModal(id, side);
      } else {
        openMarketModal(id);
      }
    });
  });
}

// ----------------------------------------------------------------------------
// Vista 2: Matriz de Probabilidades
// ----------------------------------------------------------------------------
function renderMatrix() {
  const container = document.getElementById("matrixContainer");
  const f = state.friends;
  let html = `<table class="matrix-table"><thead><tr><th>Regala \\ Recibe</th>`;
  f.forEach((rec) => {
    html += `<th>${escapeHtml(rec)}</th>`;
  });
  html += `</tr></thead><tbody>`;

  f.forEach((giver) => {
    html += `<tr><th class="row-head">${escapeHtml(giver)}</th>`;
    f.forEach((receiver) => {
      if (giver === receiver) {
        html += `<td><div class="matrix-cell self">—</div></td>`;
      } else {
        const m = state.markets.find((x) => x.giver === giver && x.receiver === receiver);
        const p = m ? getMarketProb(m) : 0;
        const pct = Math.round(p * 100);
        const alpha = (0.1 + p * 0.55).toFixed(2);
        const bg = m?.resolved === "YES"
          ? "rgba(16, 185, 129, 0.45)"
          : m?.resolved === "NO"
          ? "rgba(239, 68, 68, 0.2)"
          : `rgba(16, 185, 129, ${alpha})`;
        html += `<td><div class="matrix-cell" style="background:${bg}" data-id="${escapeHtml(m?.id || "")}">${pct}%</div></td>`;
      }
    });
    html += `</tr>`;
  });

  html += `</tbody></table>`;
  container.innerHTML = html;

  container.querySelectorAll(".matrix-cell[data-id]").forEach((cell) => {
    if (!cell.dataset.id) return;
    cell.addEventListener("click", () => openMarketModal(cell.dataset.id));
  });
}

// ----------------------------------------------------------------------------
// Vista 3: Tabla de Posiciones
// ----------------------------------------------------------------------------
function renderLeaderboard() {
  const rows = state.friends
    .map((name) => {
      const u = state.users[name];
      const stats = getUserPortfolioStats(u);
      return { user: u, ...stats };
    })
    .sort((a, b) => b.totalValue - a.totalValue);

  const tbody = document.getElementById("leaderboardBody");
  tbody.innerHTML = rows
    .map((r, idx) => {
      const pnlClass = r.pnl >= 0 ? "up" : "down";
      const sign = r.pnl >= 0 ? "+" : "";
      return `
        <tr>
          <td class="mono">${idx + 1}</td>
          <td>
            <div class="trader-cell">
              <div class="avatar" style="background:${r.user.color}">${escapeHtml(getInitials(r.user.name))}</div>
              <span>${escapeHtml(r.user.name)}</span>
            </div>
          </td>
          <td class="num">${fmtMoney(r.cash)}</td>
          <td class="num">${fmtMoney(r.positionsValue)}</td>
          <td class="num"><strong>${fmtMoney(r.totalValue)}</strong></td>
          <td class="num ${pnlClass}">${sign}${fmtMoney(r.pnl)}</td>
          <td class="num ${pnlClass}">${sign}${r.roi.toFixed(1)}%</td>
        </tr>
      `;
    })
    .join("");

  const mobile = window.innerWidth <= 640;
  const ctx = document.getElementById("leaderboardChart").getContext("2d");
  if (leaderboardChartInstance) leaderboardChartInstance.destroy();
  leaderboardChartInstance = new Chart(ctx, {
    type: "bar",
    data: {
      labels: rows.map((r) => r.user.name),
      datasets: [
        {
          label: "Valor Total ($)",
          data: rows.map((r) => Number(r.totalValue.toFixed(2))),
          backgroundColor: rows.map((r) => r.user.color),
          borderRadius: 8,
          barThickness: mobile ? 16 : undefined,
        },
      ],
    },
    options: {
      indexAxis: mobile ? "y" : "x",
      responsive: true,
      maintainAspectRatio: false,
      plugins: { legend: { display: false } },
      scales: mobile
        ? {
            x: {
              grid: { color: "rgba(36,48,71,0.5)" },
              ticks: { color: "#94a3b8", font: { size: 10 }, callback: (v) => `$${v}` },
            },
            y: {
              grid: { display: false },
              ticks: { color: "#e2e8f0", font: { size: 11, weight: "600" } },
            },
          }
        : {
            x: { grid: { display: false }, ticks: { color: "#e2e8f0" } },
            y: {
              grid: { color: "rgba(36,48,71,0.5)" },
              ticks: { color: "#94a3b8", callback: (v) => `$${v}` },
            },
          },
    },
  });
}

// ----------------------------------------------------------------------------
// Vista 4: Mi Portafolio
// ----------------------------------------------------------------------------
function renderPortfolio() {
  const user = state.users[state.activeTrader];
  if (!user) return;
  const stats = getUserPortfolioStats(user);

  document.getElementById("portfolioOwnerName").textContent = user.name;
  const sign = stats.pnl >= 0 ? "+" : "";

  document.getElementById("portfolioKpis").innerHTML = `
    <div class="kpi-card">
      <div class="kpi-label">Valor Total</div>
      <div class="kpi-value mono">${fmtMoney(stats.totalValue)}</div>
    </div>
    <div class="kpi-card">
      <div class="kpi-label">Saldo Disponible</div>
      <div class="kpi-value mono">${fmtMoney(stats.cash)}</div>
    </div>
    <div class="kpi-card">
      <div class="kpi-label">En Posiciones</div>
      <div class="kpi-value mono">${fmtMoney(stats.positionsValue)}</div>
    </div>
    <div class="kpi-card">
      <div class="kpi-label">Ganancia / Pérdida</div>
      <div class="kpi-value mono ${stats.pnl >= 0 ? "up" : "down"}">${sign}${fmtMoney(stats.pnl)} (${sign}${stats.roi.toFixed(1)}%)</div>
    </div>
  `;

  const tbody = document.getElementById("portfolioBody");
  if (!stats.openPositions.length) {
    tbody.innerHTML = `<tr><td colspan="8" style="text-align:center;padding:28px;" class="muted">Aún no tienes apuestas abiertas. ¡Explora los mercados y haz tu primera predicción!</td></tr>`;
    return;
  }

  tbody.innerHTML = stats.openPositions
    .map((p) => {
      const pnlClass = p.pnl >= 0 ? "up" : "down";
      const s = p.pnl >= 0 ? "+" : "";
      return `
        <tr>
          <td><strong>${escapeHtml(p.market.giver)} → ${escapeHtml(p.market.receiver)}</strong></td>
          <td><span class="tag ${p.side === "YES" ? "tag-yes" : "tag-no"}">${p.side === "YES" ? "SÍ" : "NO"}</span></td>
          <td class="num">${p.shares.toFixed(2)}</td>
          <td class="num">${fmtCents(p.avgCost)}</td>
          <td class="num">${fmtCents(p.currentPrice)}</td>
          <td class="num">${fmtMoney(p.value)}</td>
          <td class="num ${pnlClass}">${s}${fmtMoney(p.pnl)}</td>
          <td class="num">
            <button class="btn btn-ghost btn-sm" data-open-market="${escapeHtml(p.market.id)}" data-side="${p.side}">Gestionar</button>
          </td>
        </tr>
      `;
    })
    .join("");

  tbody.querySelectorAll("[data-open-market]").forEach((btn) => {
    btn.addEventListener("click", () => {
      openMarketModal(btn.dataset.openMarket, btn.dataset.side, "sell");
    });
  });
}

// ----------------------------------------------------------------------------
// Vista 5: Actividad en Vivo
// ----------------------------------------------------------------------------
function renderActivity() {
  const list = document.getElementById("activityList");
  if (!state.trades.length) {
    list.innerHTML = `<div style="padding:28px;text-align:center;" class="muted">No hay operaciones registradas todavía.</div>`;
    return;
  }

  list.innerHTML = state.trades
    .slice(0, 50)
    .map((tr) => {
      const m = state.markets.find((x) => x.id === tr.marketId);
      const label = m ? `${m.giver} → ${m.receiver}` : tr.marketId;
      const actionText = tr.action === "BUY" ? "compró" : "vendió";
      const sideBadge = `<span class="tag ${tr.side === "YES" ? "tag-yes" : "tag-no"}">${tr.side === "YES" ? "SÍ" : "NO"}</span>`;
      return `
        <div class="activity-item" role="button" tabindex="0" data-market-id="${escapeHtml(tr.marketId)}" data-side="${escapeHtml(tr.side)}">
          <div class="activity-main">
            <div class="avatar" style="background:${getUserColor(tr.trader)}">${escapeHtml(getInitials(tr.trader))}</div>
            <span><strong>${escapeHtml(tr.trader)}</strong> ${actionText} ${sideBadge} en <strong>${escapeHtml(label)}</strong> por <strong class="mono">${fmtMoney(tr.amount)}</strong> (${tr.shares} acc. @ ${fmtCents(tr.price)})</span>
          </div>
          <span class="activity-time">${timeAgo(tr.t)} · Ver →</span>
        </div>
      `;
    })
    .join("");

  list.querySelectorAll(".activity-item[data-market-id]").forEach((item) => {
    const open = () => openMarketModal(item.dataset.marketId, item.dataset.side || "YES");
    item.addEventListener("click", open);
    item.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        open();
      }
    });
  });
}

// ----------------------------------------------------------------------------
// Modal de Detalle de Mercado y Ticket de Apuesta
// ----------------------------------------------------------------------------
function openMarketModal(marketId, initialSide = "YES", initialMode = "buy") {
  currentModalMarketId = marketId;
  tradeSide = initialSide;
  tradeMode = initialMode;
  document.getElementById("marketModal").classList.add("open");
  document.getElementById("marketModal").setAttribute("aria-hidden", "false");
  renderMarketModal(marketId);
}

function closeMarketModal() {
  if (document.activeElement instanceof HTMLElement) {
    document.activeElement.blur();
  }
  currentModalMarketId = null;
  document.getElementById("marketModal").classList.remove("open");
  document.getElementById("marketModal").setAttribute("aria-hidden", "true");
}

function renderMarketModal(marketId) {
  const m = state.markets.find((x) => x.id === marketId);
  if (!m) return;

  const prob = getMarketProb(m);
  const delta = getMarketDelta(m);
  const yesCents = Math.max(1, Math.min(99, Math.round(prob * 100)));
  const noCents = 100 - yesCents;

  document.getElementById("modalAvatars").innerHTML = `
    <div class="avatar-pair">
      <div class="avatar" style="background:${getUserColor(m.giver)}">${escapeHtml(getInitials(m.giver))}</div>
      <div class="avatar" style="background:${getUserColor(m.receiver)}">${escapeHtml(getInitials(m.receiver))}</div>
    </div>
  `;

  document.getElementById("modalBadges").innerHTML = m.resolved
    ? `<span class="tag ${m.resolved === "YES" ? "tag-yes" : "tag-no"}">MERCADO RESUELTO: ${m.resolved === "YES" ? "SÍ" : "NO"}</span>`
    : `<span class="tag tag-gold">INTERCAMBIO NAVIDEÑO</span>`;

  document.getElementById("modalMarketTitle").textContent = `¿${m.giver} le regala a ${m.receiver}?`;
  document.getElementById("modalProb").textContent = fmtPct(prob);

  const deltaEl = document.getElementById("modalDelta");
  const sign = delta >= 0 ? "+" : "";
  deltaEl.textContent = `${sign}${(delta * 100).toFixed(1)}%`;
  deltaEl.className = `detail-delta mono ${delta >= 0 ? "up" : "down"}`;

  document.getElementById("modalVolume").textContent = fmtMoney(m.volume);

  // Filtrar historial por timeframe
  let hist = m.history || [];
  const now = Date.now();
  if (detailTimeframe === "24h") {
    hist = hist.filter((pt) => pt.t >= now - 24 * 3600 * 1000);
  } else if (detailTimeframe === "6h") {
    hist = hist.filter((pt) => pt.t >= now - 6 * 3600 * 1000);
  }
  if (hist.length < 2) hist = m.history;

  renderLineChart("detailChart", hist, prob >= 0.5 ? "#10b981" : "#3b82f6", (c) => {
    if (detailChartInstance) detailChartInstance.destroy();
    detailChartInstance = c;
  });

  // Últimas operaciones en este mercado
  const marketTrades = state.trades.filter((t) => t.marketId === m.id).slice(0, 8);
  const tradesListEl = document.getElementById("modalTradesList");
  tradesListEl.innerHTML = marketTrades.length
    ? marketTrades
        .map(
          (t) => `
      <div class="mini-trade-row">
        <span><strong>${escapeHtml(t.trader)}</strong> ${t.action === "BUY" ? "compró" : "vendió"} <strong class="${t.side === "YES" ? "up" : "down"}">${t.side === "YES" ? "SÍ" : "NO"}</strong></span>
        <span class="mono">${fmtMoney(t.amount)} · ${timeAgo(t.t)}</span>
      </div>`
        )
        .join("")
    : `<div class="muted" style="font-size:12px;">Sin operaciones aún en este mercado.</div>`;

  // Ticket UI
  document.querySelectorAll(".ticket-tab").forEach((t) => {
    t.classList.toggle("active", t.dataset.mode === tradeMode);
  });
  document.getElementById("btnSideYes").classList.toggle("active", tradeSide === "YES");
  document.getElementById("btnSideNo").classList.toggle("active", tradeSide === "NO");
  document.getElementById("ticketYesPrice").textContent = `${yesCents}¢`;
  document.getElementById("ticketNoPrice").textContent = `${noCents}¢`;

  updateTicketCalculations();
}

function updateTicketCalculations() {
  const m = state.markets.find((x) => x.id === currentModalMarketId);
  const user = state.users[state.activeTrader];
  if (!m || !user) return;

  const pos = user.positions[m.id] || { yesShares: 0, noShares: 0 };
  const ownedShares = tradeSide === "YES" ? pos.yesShares : pos.noShares;
  const inputEl = document.getElementById("tradeAmountInput");
  const rawVal = Number(inputEl.value) || 0;

  const warnEl = document.getElementById("ticketWarning");
  const execBtn = document.getElementById("executeTradeBtn");
  const blockReason = getMarketBlockReason(m, user.name);
  const isBlocked = Boolean(blockReason);

  document.querySelectorAll("#quickAmounts .quick-btn[data-add]").forEach((btn) => {
    btn.textContent = tradeMode === "buy" ? `+$${btn.dataset.add}` : `+${btn.dataset.add}`;
  });

  if (tradeMode === "buy") {
    document.getElementById("tradeAmountLabel").textContent = "Monto a apostar ($)";
    document.getElementById("amountPrefix").textContent = "$";
    document.getElementById("ticketAvailable").textContent = `Disp: ${fmtMoney(user.cash)}`;
    document.getElementById("summarySharesLabel").textContent = "Acciones estimadas";
    document.getElementById("summaryReturnLabel").textContent = "Retorno potencial";

    const sim = calcBuySimulation(m, tradeSide, rawVal);
    const profitPct = rawVal > 0 ? ((sim.payout - rawVal) / rawVal) * 100 : 0;
    const impact = (sim.newProb - getMarketProb(m)) * 100;

    document.getElementById("summaryAvgPrice").textContent = fmtCents(sim.avgPrice);
    document.getElementById("summaryShares").textContent = sim.shares.toFixed(2);
    document.getElementById("summaryReturn").textContent = `${fmtMoney(sim.payout)} (+${profitPct.toFixed(0)}%)`;
    document.getElementById("summaryImpact").textContent = `${impact >= 0 ? "+" : ""}${impact.toFixed(1)}%`;

    const invalid = m.resolved || isBlocked || rawVal <= 0 || rawVal > user.cash + 0.001;
    warnEl.hidden = !m.resolved && !isBlocked && rawVal <= user.cash + 0.001;
    if (m.resolved) warnEl.textContent = "Este mercado ya fue resuelto.";
    else if (isBlocked) warnEl.textContent = blockReason;
    else if (rawVal > user.cash + 0.001) warnEl.textContent = "Tu saldo disponible no es suficiente.";

    execBtn.disabled = invalid;
    execBtn.className = `btn btn-block ${tradeSide === "YES" ? "btn-yes" : "btn-no"}`;
    execBtn.textContent = `Comprar ${tradeSide === "YES" ? "SÍ" : "NO"}`;
  } else {
    document.getElementById("tradeAmountLabel").textContent = "Acciones a vender";
    document.getElementById("amountPrefix").textContent = "#";
    document.getElementById("ticketAvailable").textContent = `Tienes: ${ownedShares.toFixed(2)}`;
    document.getElementById("summarySharesLabel").textContent = "Recibirás";
    document.getElementById("summaryReturnLabel").textContent = "Valor estimado";

    const sim = calcSellSimulation(m, tradeSide, Math.min(rawVal, ownedShares));
    const impact = (sim.newProb - getMarketProb(m)) * 100;

    document.getElementById("summaryAvgPrice").textContent = fmtCents(sim.avgPrice);
    document.getElementById("summaryShares").textContent = fmtMoney(sim.proceeds);
    document.getElementById("summaryReturn").textContent = fmtMoney(sim.proceeds);
    document.getElementById("summaryImpact").textContent = `${impact >= 0 ? "+" : ""}${impact.toFixed(1)}%`;

    const invalid = m.resolved || isBlocked || rawVal <= 0 || rawVal > ownedShares + 0.01;
    warnEl.hidden = !m.resolved && !isBlocked && rawVal <= ownedShares + 0.01;
    if (m.resolved) warnEl.textContent = "Este mercado ya fue resuelto.";
    else if (isBlocked) warnEl.textContent = blockReason;
    else if (rawVal > ownedShares + 0.01) warnEl.textContent = "No tienes tantas acciones de este lado.";

    execBtn.disabled = invalid;
    execBtn.className = `btn btn-block btn-primary`;
    execBtn.textContent = `Vender ${tradeSide === "YES" ? "SÍ" : "NO"}`;
  }
}

// ----------------------------------------------------------------------------
// Modales de Configuración, Resolución y Sincronización
// ----------------------------------------------------------------------------
function openSetupModal(defaultTab = "group") {
  document.getElementById("friendsListInput").value = state.friends.join("\n");
  document.getElementById("initialBalanceInput").value = state.initialBalance;
  document.getElementById("liquidityInput").value = state.liquidity;

  const showGroupTab = isLocalHost && defaultTab !== "resolveOnly";
  const groupTabBtn = document.querySelector('.setup-tab[data-stab="group"]');
  if (groupTabBtn) groupTabBtn.hidden = !showGroupTab;
  const activeTab = defaultTab === "resolveOnly" || defaultTab === "resolve" ? "resolve" : "group";
  document.querySelectorAll(".setup-tab").forEach((t) => t.classList.toggle("active", t.dataset.stab === activeTab));
  document.querySelectorAll(".setup-pane").forEach((p) => p.classList.toggle("active", p.id === `stab-${activeTab}`));

  const resolveList = document.getElementById("resolveList");
  resolveList.innerHTML = state.friends
    .map((giver) => {
      const currentMatch = state.markets.find((m) => m.giver === giver && m.resolved === "YES")?.receiver || "";
      const options = [`<option value="">-- Seleccionar --</option>`]
        .concat(
          state.friends
            .filter((r) => r !== giver)
            .map((r) => `<option value="${escapeHtml(r)}" ${r === currentMatch ? "selected" : ""}>${escapeHtml(r)}</option>`)
        )
        .join("");
      return `
        <div class="resolve-row">
          <span><strong>${escapeHtml(giver)}</strong> le regaló a:</span>
          <select data-resolve-giver="${escapeHtml(giver)}">${options}</select>
        </div>
      `;
    })
    .join("");

  document.getElementById("setupModal").classList.add("open");
  document.getElementById("setupModal").setAttribute("aria-hidden", "false");
}

function closeSetupModal() {
  if (document.activeElement instanceof HTMLElement) {
    document.activeElement.blur();
  }
  document.getElementById("setupModal").classList.remove("open");
  document.getElementById("setupModal").setAttribute("aria-hidden", "true");
}

async function resolveAllMarkets() {
  const selects = document.querySelectorAll("[data-resolve-giver]");
  const assignments = {};
  for (const sel of selects) {
    if (!sel.value) {
      showToast("Selecciona a quién le regaló cada participante.", true);
      return;
    }
    assignments[sel.dataset.resolveGiver] = sel.value;
  }

  const uniqueReceivers = new Set(Object.values(assignments));
  if (uniqueReceivers.size !== state.friends.length) {
    showToast("Cada participante debe recibir exactamente un regalo (no repitas destinatarios).", true);
    return;
  }

  const resolveBtn = document.getElementById("btnResolveMarkets");
  if (resolveBtn) resolveBtn.disabled = true;

  try {
    const txRes = await SantaCloud.transact((remoteState) => {
      remoteState.markets.forEach((m) => {
        if (m.resolved) return;
        const winnerSide = assignments[m.giver] === m.receiver ? "YES" : "NO";
        m.resolved = winnerSide;
        if (!Array.isArray(m.history)) m.history = [];
        m.history.push({ t: Date.now(), p: winnerSide === "YES" ? 1 : 0 });

        Object.values(remoteState.users).forEach((u) => {
          const pos = u.positions?.[m.id];
          if (!pos) return;
          const winningShares = winnerSide === "YES" ? pos.yesShares : pos.noShares;
          if (winningShares > 0) {
            u.cash = Number((u.cash + winningShares * 1).toFixed(2));
          }
          pos.yesShares = 0;
          pos.noShares = 0;
        });
      });
      return { ok: true, message: "¡Intercambio resuelto! Se pagaron todas las apuestas ganadoras." };
    });

    if (!txRes.ok) {
      showToast(txRes.error || "No se pudo resolver.", true);
      return;
    }
    state = { ...txRes.state, activeTrader: state.activeTrader };
    saveState(false);
    closeSetupModal();
    renderAll();
    openResultsModal();
    showToast(txRes.message);
  } catch (err) {
    console.error("Error al resolver en Firestore:", err);
    showToast("No se pudo guardar la resolución en la nube. Intenta de nuevo.", true);
  } finally {
    if (resolveBtn) resolveBtn.disabled = false;
  }
}

// ----------------------------------------------------------------------------
// Utilidades y Eventos
// ----------------------------------------------------------------------------
function showToast(msg, isError = false) {
  const container = document.getElementById("toastContainer");
  const el = document.createElement("div");
  el.className = `toast ${isError ? "error" : ""}`;
  el.textContent = msg;
  container.appendChild(el);
  setTimeout(() => el.remove(), 3400);
}

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function initEvents() {
  // Tabs principales
  document.querySelectorAll(".tab").forEach((tab) => {
    tab.addEventListener("click", () => {
      currentView = tab.dataset.view;
      document.querySelectorAll(".tab").forEach((t) => {
        t.classList.toggle("active", t === tab);
        t.setAttribute("aria-selected", t === tab ? "true" : "false");
      });
      document.querySelectorAll(".view").forEach((v) => v.classList.remove("active"));
      document.getElementById(`view-${currentView}`).classList.add("active");
      renderAll();
    });
  });

  // Cambio de apostador (solo si no está bloqueado en este navegador)
  document.getElementById("activeTraderSelect").addEventListener("change", (e) => {
    if (getLockedTrader()) {
      e.target.value = getLockedTrader();
      return;
    }
    state.activeTrader = e.target.value;
    saveState();
    renderAll();
    if (currentModalMarketId) updateTicketCalculations();
  });

  // Filtros
  document.getElementById("searchInput").addEventListener("input", renderMarketsGrid);
  document.getElementById("filterGiver").addEventListener("change", renderMarketsGrid);
  document.getElementById("filterReceiver").addEventListener("change", renderMarketsGrid);
  document.getElementById("sortBy").addEventListener("change", renderMarketsGrid);

  document.querySelectorAll(".pill-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      statusFilter = btn.dataset.status;
      document.querySelectorAll(".pill-btn").forEach((b) => b.classList.toggle("active", b === btn));
      renderMarketsGrid();
    });
  });

  // Modal Mercado
  document.getElementById("closeMarketModal").addEventListener("click", closeMarketModal);
  document.getElementById("marketModal").addEventListener("click", (e) => {
    if (e.target.id === "marketModal") closeMarketModal();
  });

  document.querySelectorAll(".ticket-tab").forEach((tab) => {
    tab.addEventListener("click", () => {
      tradeMode = tab.dataset.mode;
      renderMarketModal(currentModalMarketId);
    });
  });

  document.getElementById("btnSideYes").addEventListener("click", () => {
    tradeSide = "YES";
    renderMarketModal(currentModalMarketId);
  });
  document.getElementById("btnSideNo").addEventListener("click", () => {
    tradeSide = "NO";
    renderMarketModal(currentModalMarketId);
  });

  document.querySelectorAll(".tf-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      detailTimeframe = btn.dataset.tf;
      document.querySelectorAll(".tf-btn").forEach((b) => b.classList.toggle("active", b === btn));
      renderMarketModal(currentModalMarketId);
    });
  });

  document.getElementById("tradeAmountInput").addEventListener("input", updateTicketCalculations);
  document.querySelectorAll(".quick-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      const input = document.getElementById("tradeAmountInput");
      const user = state.users[state.activeTrader];
      const m = state.markets.find((x) => x.id === currentModalMarketId);
      if (!user || !m) return;

      if (btn.dataset.max) {
        if (tradeMode === "buy") {
          input.value = Number(user.cash.toFixed(2));
        } else {
          const pos = user.positions[m.id] || { yesShares: 0, noShares: 0 };
          input.value = (tradeSide === "YES" ? pos.yesShares : pos.noShares).toFixed(2);
        }
      } else {
        input.value = (Number(input.value) || 0) + Number(btn.dataset.add);
      }
      updateTicketCalculations();
    });
  });

  document.getElementById("executeTradeBtn").addEventListener("click", () => {
    const val = document.getElementById("tradeAmountInput").value;
    executeTrade(currentModalMarketId, tradeSide, tradeMode, val);
  });

  // Modal Admin Password (botón Resolver en footer)
  document.getElementById("btnFooterResolve").addEventListener("click", () => {
    document.getElementById("adminPasswordInput").value = "";
    document.getElementById("adminAuthModal").classList.add("open");
    document.getElementById("adminAuthModal").setAttribute("aria-hidden", "false");
    setTimeout(() => document.getElementById("adminPasswordInput").focus(), 50);
  });

  const closeAdminAuth = () => {
    if (document.activeElement instanceof HTMLElement) {
      document.activeElement.blur();
    }
    document.getElementById("adminAuthModal").classList.remove("open");
    document.getElementById("adminAuthModal").setAttribute("aria-hidden", "true");
  };

  document.getElementById("closeAdminAuthModal").addEventListener("click", closeAdminAuth);
  document.getElementById("adminAuthModal").addEventListener("click", (e) => {
    if (e.target.id === "adminAuthModal") closeAdminAuth();
  });

  document.getElementById("adminAuthForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const pwd = document.getElementById("adminPasswordInput").value;
    const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(pwd));
    const hex = Array.from(new Uint8Array(buf))
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
    if (hex !== ADMIN_PASS_SHA256) {
      showToast("Contraseña incorrecta.", true);
      return;
    }
    closeAdminAuth();
    openSetupModal("resolveOnly");
  });

  // Modal Setup
  document.getElementById("btnSetup").addEventListener("click", () => openSetupModal("group"));
  document.getElementById("closeSetupModal").addEventListener("click", closeSetupModal);
  document.getElementById("setupModal").addEventListener("click", (e) => {
    if (e.target.id === "setupModal") closeSetupModal();
  });

  document.querySelectorAll(".setup-tab").forEach((tab) => {
    tab.addEventListener("click", () => {
      document.querySelectorAll(".setup-tab").forEach((t) => t.classList.toggle("active", t === tab));
      document.querySelectorAll(".setup-pane").forEach((p) => p.classList.remove("active"));
      document.getElementById(`stab-${tab.dataset.stab}`).classList.add("active");
    });
  });

  document.getElementById("btnApplyGroup").addEventListener("click", () => {
    const raw = document.getElementById("friendsListInput").value;
    const names = raw
      .split(/[\n,]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    const unique = [...new Set(names)];
    if (unique.length < 3) {
      showToast("Agrega al menos 3 amigos distintos.", true);
      return;
    }
    const bal = Math.max(10, Number(document.getElementById("initialBalanceInput").value) || 100);
    const liq = Math.max(10, Number(document.getElementById("liquidityInput").value) || 100);
    state = createFreshState(unique, bal, liq, false);
    lockedTraderMemory = null;
    lockedRecipientMemory = null;
    localStorage.removeItem(LOCKED_TRADER_KEY);
    localStorage.removeItem(LOCKED_RECIPIENT_KEY);
    saveState();
    closeSetupModal();
    renderAll();
    showToast(`Quiniela creada con ${unique.length} amigos (${state.markets.length} mercados).`);
  });

  document.getElementById("btnResetDemo").addEventListener("click", () => {
    state = createFreshState(DEFAULT_FRIENDS, 100, 100, false);
    lockedTraderMemory = null;
    lockedRecipientMemory = null;
    localStorage.removeItem(LOCKED_TRADER_KEY);
    localStorage.removeItem(LOCKED_RECIPIENT_KEY);
    saveState();
    closeSetupModal();
    renderAll();
    showToast("Se reinició la quiniela con $100 por persona.");
  });

  document.getElementById("btnResolveMarkets").addEventListener("click", resolveAllMarkets);

  // Modal Sync
  document.getElementById("btnShareState").addEventListener("click", () => {
    document.getElementById("syncFeedback").textContent = "";
    document.getElementById("syncModal").classList.add("open");
    document.getElementById("syncModal").setAttribute("aria-hidden", "false");
  });
  document.getElementById("closeSyncModal").addEventListener("click", () => {
    document.getElementById("syncModal").classList.remove("open");
    document.getElementById("syncModal").setAttribute("aria-hidden", "true");
  });

  document.getElementById("btnCopyShareLink").addEventListener("click", async () => {
    const encoded = btoa(unescape(encodeURIComponent(JSON.stringify(state))));
    const url = `${window.location.origin}${window.location.pathname}#state=${encoded}`;
    try {
      await navigator.clipboard.writeText(url);
      document.getElementById("syncFeedback").textContent = "¡Enlace copiado! Compártelo en el grupo de WhatsApp.";
    } catch {
      document.getElementById("syncFeedback").textContent = "Copia este enlace manualmente desde la barra de direcciones.";
      window.location.hash = `state=${encoded}`;
    }
  });

  document.getElementById("btnExportJson").addEventListener("click", () => {
    const blob = new Blob([JSON.stringify(state, null, 2)], { type: "application/json" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `santamarket-quiniela-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
  });

  document.getElementById("importJsonInput").addEventListener("change", (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      try {
        const parsed = JSON.parse(reader.result);
        if (!parsed.markets || !parsed.users) throw new Error("Formato inválido");
        state = parsed;
        saveState();
        document.getElementById("syncModal").classList.remove("open");
        renderAll();
        showToast("Quiniela importada correctamente.");
      } catch {
        showToast("El archivo JSON no es válido.", true);
      }
    };
    reader.readAsText(file);
  });
  // Modal Resultados
  document.getElementById("btnOpenResults").addEventListener("click", openResultsModal);
  document.getElementById("closeResultsModal").addEventListener("click", closeResultsModal);
  document.getElementById("resultsModal").addEventListener("click", (e) => {
    if (e.target.id === "resultsModal") closeResultsModal();
  });

  // Modal Welcome / ¿Cómo funciona?
  document.getElementById("btnHowItWorks").addEventListener("click", openWelcomeModal);

  document.getElementById("btnWelcomeEnter").addEventListener("click", () => {
    const locked = getLockedTrader();
    const lockedRec = getLockedRecipient();
    const selectedBtn = document.querySelector(".welcome-friend-btn.active");
    const name = locked || (selectedBtn ? selectedBtn.dataset.name : state.friends[0]);
    const recSelect = document.getElementById("welcomeRecipientSelect");
    const recipient = lockedRec || recSelect.value;

    if (!name) return;
    if (!recipient || recipient === name) {
      showToast("Selecciona a quién te tocó regalarle para bloquear esas apuestas.", true);
      return;
    }

    state.activeTrader = name;
    lockedTraderMemory = name;
    lockedRecipientMemory = recipient;
    localStorage.setItem(LOCKED_TRADER_KEY, name);
    localStorage.setItem(LOCKED_RECIPIENT_KEY, recipient);
    const u = state.users[name];

    saveState(false);

    if (document.activeElement instanceof HTMLElement) {
      document.activeElement.blur();
    }
    document.getElementById("welcomeModal").classList.remove("open");
    document.getElementById("welcomeModal").setAttribute("aria-hidden", "true");
    renderAll();
    showToast(`¡Bienvenido ${name}! Perfil guardado con ${fmtMoney(u.cash)}.`);
  });
}

function populateWelcomeRecipientSelect(giverName) {
  const recSelect = document.getElementById("welcomeRecipientSelect");
  const lockedRec = getLockedRecipient();
  const options = ['<option value="">-- Elige a quién le regalas --</option>']
    .concat(
      state.friends
        .filter((f) => f !== giverName)
        .map((f) => `<option value="${escapeHtml(f)}" ${f === lockedRec ? "selected" : ""}>${escapeHtml(f)}</option>`)
    )
    .join("");
  recSelect.innerHTML = options;
  recSelect.disabled = Boolean(lockedRec);
}

function openWelcomeModal() {
  const locked = getLockedTrader();
  const grid = document.getElementById("welcomeFriendsGrid");
  const current = locked || state.activeTrader || state.friends[0];
  grid.innerHTML = state.friends
    .map(
      (name) => `
      <button type="button" class="welcome-friend-btn ${name === current ? "active" : ""}" data-name="${escapeHtml(name)}" ${locked ? "disabled" : ""}>
        <span class="avatar" style="background:${getUserColor(name)};width:26px;height:26px;font-size:11px;border:none;">${escapeHtml(getInitials(name))}</span>
        <span>${escapeHtml(name)}</span>
      </button>
    `
    )
    .join("");

  populateWelcomeRecipientSelect(current);

  if (!locked) {
    grid.querySelectorAll(".welcome-friend-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        grid.querySelectorAll(".welcome-friend-btn").forEach((b) => b.classList.remove("active"));
        btn.classList.add("active");
        populateWelcomeRecipientSelect(btn.dataset.name);
      });
    });
  }

  document.getElementById("welcomeModal").classList.add("open");
  document.getElementById("welcomeModal").setAttribute("aria-hidden", "false");
}

// Inicialización + Sincronización en Vivo con Cloud Firestore (privado en módulo)
function initCloudSync() {
  SantaCloud.subscribe(
    (remote) => {
      if (!remote || !Array.isArray(remote.markets) || !remote.users) return;
      const locked = getLockedTrader();
      const currentTrader = locked || state.activeTrader || remote.friends?.[0] || DEFAULT_FRIENDS[0];
      state = {
        ...remote,
        activeTrader: remote.friends?.includes(currentTrader) ? currentTrader : remote.friends?.[0] || "",
      };
      saveState(false);
      renderAll();
      if (currentModalMarketId) {
        renderMarketModal(currentModalMarketId);
      }
    },
    () => state
  );
}

// Revertir si alguien intenta alterar localStorage desde otra pestaña/consola
window.addEventListener("storage", (e) => {
  if (e.key === LOCKED_TRADER_KEY && lockedTraderMemory) {
    localStorage.setItem(LOCKED_TRADER_KEY, lockedTraderMemory);
  }
  if (e.key === LOCKED_RECIPIENT_KEY && lockedRecipientMemory) {
    localStorage.setItem(LOCKED_RECIPIENT_KEY, lockedRecipientMemory);
  }
  if (e.key === STORAGE_KEY) {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
  }
});

const isLocalHost =
  window.location.hostname === "localhost" ||
  window.location.hostname === "127.0.0.1" ||
  window.location.protocol === "file:";

if (isLocalHost) {
  document.getElementById("btnShareState").hidden = false;
  document.getElementById("btnSetup").hidden = false;
}

initEvents();
renderAll();
initCloudSync();
startCountdownTicker();
startAutoBackup();
if (!getLockedTrader() || !getLockedRecipient()) {
  openWelcomeModal();
}

// ----------------------------------------------------------------------------
// Respaldo automático periódico (cada 5 min en nube + historial local)
// ----------------------------------------------------------------------------
async function runAutoBackup() {
  if (!state.trades || state.trades.length === 0) return;

  // 1. Respaldo local (últimos 10 snapshots en localStorage)
  try {
    const raw = localStorage.getItem(BACKUP_STORAGE_KEY);
    const list = raw ? JSON.parse(raw) : [];
    const last = list[0];
    if (!last || last.tradesCount !== state.trades.length) {
      list.unshift({
        savedAt: new Date().toISOString(),
        tradesCount: state.trades.length,
        state: buildCloudPayload(state),
      });
      localStorage.setItem(BACKUP_STORAGE_KEY, JSON.stringify(list.slice(0, 10)));
    }
  } catch {}

  // 2. Respaldo inmutable en Firestore cada ventana de 5 minutos
  try {
    const bucket = Math.floor(Date.now() / (5 * 60 * 1000));
    const backupRef = doc(db, "backups", `santamarket-2026-${bucket}`);
    await setDoc(backupRef, buildCloudPayload(state));
  } catch {
    // Si otro amigo ya creó el respaldo de este bloque de 5 min, las reglas lo rechazan sin afectar nada.
  }
}

function startAutoBackup() {
  setTimeout(runAutoBackup, 15000);
  setInterval(runAutoBackup, 5 * 60 * 1000);
}

// ----------------------------------------------------------------------------
// Contador regresivo (Mañana 6 de Dic · 10:00 PM) y Modal de Resultados
// ----------------------------------------------------------------------------
function renderResultsModal() {
  const rows = state.friends
    .map((name) => {
      const u = state.users[name];
      const stats = getUserPortfolioStats(u);
      return { user: u, ...stats };
    })
    .sort((a, b) => b.totalValue - a.totalValue);

  const anyResolved = state.markets.some((m) => m.resolved);
  document.getElementById("resultsStatusTag").textContent = anyResolved
    ? "RESULTADOS FINALES LIQUIDADOS"
    : "POSICIONES AL CIERRE (9:00 PM)";
  document.getElementById("resultsSubtitle").textContent = anyResolved
    ? "Las parejas ya fueron reveladas y todas las acciones ganadoras pagaron $1.00."
    : "Aún faltan por confirmar las parejas reales; aquí está cuánto lleva ganado cada quien hasta ahora.";

  const medals = ["🥇", "🥈", "🥉"];
  document.getElementById("resultsPodium").innerHTML = rows
    .slice(0, 3)
    .map((r, idx) => {
      const sign = r.pnl >= 0 ? "+" : "";
      return `
        <div class="podium-card ${idx === 0 ? "first" : ""}">
          <div class="podium-rank">${medals[idx]}</div>
          <div class="podium-name">${escapeHtml(r.user.name)}</div>
          <div class="mono" style="font-size:15px;font-weight:800;margin-top:2px;">${fmtMoney(r.totalValue)}</div>
          <div class="podium-pnl mono ${r.pnl >= 0 ? "up" : "down"}">${sign}${fmtMoney(r.pnl)}</div>
        </div>
      `;
    })
    .join("");

  document.getElementById("resultsTableBody").innerHTML = rows
    .map((r, idx) => {
      const sign = r.pnl >= 0 ? "+" : "";
      const cls = r.pnl >= 0 ? "up" : "down";
      return `
        <tr>
          <td class="mono">${idx + 1}</td>
          <td><strong>${escapeHtml(r.user.name)}</strong></td>
          <td class="num"><strong>${fmtMoney(r.totalValue)}</strong></td>
          <td class="num ${cls}">${sign}${fmtMoney(r.pnl)}</td>
          <td class="num ${cls}">${sign}${r.roi.toFixed(1)}%</td>
        </tr>
      `;
    })
    .join("");

  const resolvedPairs = state.markets.filter((m) => m.resolved === "YES");
  const pairsWrap = document.getElementById("resultsPairsWrap");
  if (resolvedPairs.length) {
    pairsWrap.hidden = false;
    document.getElementById("resultsPairsGrid").innerHTML = resolvedPairs
      .map(
        (m) => `
        <div class="result-pair-chip">
          <strong>${escapeHtml(m.giver)}</strong> → ${escapeHtml(m.receiver)}
        </div>`
      )
      .join("");
  } else {
    pairsWrap.hidden = true;
  }
}

function openResultsModal() {
  renderResultsModal();
  document.getElementById("resultsModal").classList.add("open");
  document.getElementById("resultsModal").setAttribute("aria-hidden", "false");
}

function closeResultsModal() {
  if (document.activeElement instanceof HTMLElement) {
    document.activeElement.blur();
  }
  document.getElementById("resultsModal").classList.remove("open");
  document.getElementById("resultsModal").setAttribute("aria-hidden", "true");
}

function startCountdownTicker() {
  const timerEl = document.getElementById("countdownTimer");
  const tagEl = document.getElementById("countdownTag");
  const titleEl = document.getElementById("countdownTitle");
  const subEl = document.getElementById("countdownSub");
  const btnEl = document.getElementById("btnOpenResults");

  function tick() {
    const diff = RESULTS_TARGET_MS - Date.now();
    const anyResolved = state.markets.some((m) => m.resolved);

    if (diff <= 0 || anyResolved) {
      timerEl.textContent = "00:00:00";
      timerEl.style.color = "#10b981";
      tagEl.textContent = "¡RESULTADOS DISPONIBLES!";
      tagEl.className = "tag tag-yes";
      titleEl.textContent = "Llegó la hora de la verdad — Resultados de la Quiniela";
      subEl.textContent = "Revisa cuánto ganó cada participante en el intercambio navideño.";
      btnEl.hidden = false;

      if (document.getElementById("resultsModal").classList.contains("open")) {
        renderResultsModal();
      } else if (!sessionStorage.getItem(RESULTS_AUTO_SHOWN_KEY) && getLockedTrader()) {
        sessionStorage.setItem(RESULTS_AUTO_SHOWN_KEY, "1");
        openResultsModal();
      }
      return;
    }

    const totalSec = Math.floor(diff / 1000);
    const days = Math.floor(totalSec / 86400);
    const hrs = Math.floor((totalSec % 86400) / 3600);
    const mins = Math.floor((totalSec % 3600) / 60);
    const secs = totalSec % 60;
    const pad = (n) => String(n).padStart(2, "0");

    timerEl.textContent = days > 0
      ? `${days}d ${pad(hrs)}:${pad(mins)}:${pad(secs)}`
      : `${pad(hrs)}:${pad(mins)}:${pad(secs)}`;
  }

  tick();
  setInterval(tick, 1000);
}

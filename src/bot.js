#!/usr/bin/env node
/**
 * Richup.io Bot v2 - 完整功能版
 * 支持: 出狱策略 / 拍卖竞价 / 升级房屋 / 交易判断 / 地产购买
 */
const puppeteer = require("puppeteer-extra");
const StealthPlugin = require("puppeteer-extra-plugin-stealth");
puppeteer.use(StealthPlugin());

const LOOP_DELAY = 1200;

let log = (...args) => console.log(`[Bot]`, ...args);

/* ================================================================
   游戏状态读取（DOM + Zustand Store）
   ================================================================ */

async function readGameState(page) {
  return page.evaluate(() => {
    const state = { myTurn: false, myMoney: 0, myPosition: -1, myId: null,
      myInJail: false, myPardonCards: 0, myProperties: [], allProperties: [],
      players: [], currentPlayerId: null, dice: null, doublesInARow: 0,
      canRoll: false, canBuy: false, canEndTurn: false, hasAuction: false,
      auctionBlockIdx: -1, auctionCurrentBid: 0, auctionBidder: null,
      visibleButtons: [], canPayJail: false, canUsePardon: false,
      canUpgrade: [], canDowngrade: [], canMortgage: [], canUnmortgage: [],
      tradeProposals: [],
    };

    // ── Read from DOM ──
    // Players
    document.querySelectorAll("[data-participant-id]").forEach(el => {
      const pid = el.getAttribute("data-participant-id");
      const isMe = el.getAttribute("data-is-me") === "true";
      const moneyEl = el.querySelector('[data-testid="player-money"]');
      const money = moneyEl ? parseInt(moneyEl.textContent.replace(/[^0-9-]/g, "")) || 0 : 0;
      const nameEl = el.querySelector('[data-testid="chat-sender-name"], [class*="name"]');
      const name = nameEl ? nameEl.textContent.trim() : "?";

      const player = { id: pid, name, money, isMe };

      // Check if this player is the current one
      if (el.classList.contains("currentPlayer") || 
          el.querySelector('[class*="currentPlayer"]') ||
          el.closest('[class*="currentPlayer"]')) {
        state.currentPlayerId = pid;
      }

      state.players.push(player);
      if (isMe) {
        state.myId = pid;
        state.myMoney = money;
      }
    });

    // Buttons
    document.querySelectorAll("button:not([disabled])").forEach(btn => {
      const text = (btn.textContent || "").trim();
      state.visibleButtons.push(text);

      if (/roll\s*(the\s*)?dice|roll\s*again/i.test(text)) state.canRoll = true;
      if (/\bbuy\b/i.test(text) && !/buy back/i.test(text)) state.canBuy = true;
      if (/end\s*turn/i.test(text)) state.canEndTurn = true;
      if (/pay\s*\$?\d*.*(jail|prison|bail|out)/i.test(text) ||
          /pay.*\$50/i.test(text)) state.canPayJail = true;
      if (/pardon|get out of jail|use.*card/i.test(text)) state.canUsePardon = true;
      if (/\bbid\b/i.test(text) && !/forbid/i.test(text)) state.hasAuction = true;
    });

    // Auction modal
    const auctionModal = document.querySelector('[class*="auction"], [class*="Auction"]');
    if (auctionModal && auctionModal.offsetParent !== null) {
      state.hasAuction = true;
      const bidEl = auctionModal.querySelector('[class*="bid"], [class*="amount"], [class*="targetBid"]');
      if (bidEl) {
        state.auctionCurrentBid = parseInt(bidEl.textContent.replace(/[^0-9]/g, "")) || 0;
      }
    }

    // ── Try Zustand store ──
    try {
      // The Zustand store is on a module-scope variable. Try to find it via
      // the "useGameStore" hook or by traversing React fiber.
      const app = document.getElementById("app");
      if (app && app._reactRootContainer) {
        let fiber = app._reactRootContainer._internalRoot?.current || app._reactRootContainer;
        // Walk the fiber tree
        const walk = (f, depth) => {
          if (depth > 50) return;
          if (f && f.memoizedState) {
            // Check if this is a Zustand store hook
            const s = f.memoizedState;
            if (typeof s === "object" && s !== null && "getState" in s) {
              const gs = s.getState();
              if (gs && gs.state) {
                const g = gs.state;
                // Game state info
                if (g.participants) {
                  state.fromStore = true;
                  const me = g.participants.find(p => p.id === g.selfParticipantId);
                  if (me) {
                    state.myMoney = me.money;
                    state.myPosition = me.position ?? me.cbi;
                    state.myInJail = me.inJail || false;
                    state.myProperties = g.blocks
                      ? g.blocks.filter(b => b.owner === g.selfParticipantId).map(b => ({
                          index: g.blocks.indexOf(b),
                          level: b.level || 0,
                          isMortgaged: b.im || false,
                        }))
                      : [];
                    state.dice = g.dice || g.lastDice;
                    state.doublesInARow = g.diar || g.doublesInARow || 0;
                    state.currentPlayerIndex = g.currentPlayerIndex;
                    state.myTurn = (g.selfParticipantId &&
                      g.participants[g.currentPlayerIndex]?.id === g.selfParticipantId);

                    // Pardon cards
                    if (g.bonusCards || g.stck) {
                      const cards = g.bonusCards || { treasure: {}, surprise: {} };
                      const tHolder = cards.treasure?.pardonCardHolderId;
                      const sHolder = cards.surprise?.pardonCardHolderId;
                      state.myPardonCards = (tHolder === g.selfParticipantId ? 1 : 0) +
                                            (sHolder === g.selfParticipantId ? 1 : 0);
                    }

                    // All properties
                    if (g.blocks) {
                      state.allProperties = g.blocks.map((b, i) => ({
                        index: i, owner: b.owner, level: b.level || 0,
                        isMortgaged: b.im || false,
                      }));
                    }

                    // Trade proposals
                    if (g.trades) {
                      state.tradeProposals = g.trades.filter(t =>
                        t.recipientId === g.selfParticipantId || 
                        t.initiatorId === g.selfParticipantId
                      );
                    }

                    // Upgrade/downgrade options
                    if (g.canPerformTurnActions && me) {
                      const myBlocks = g.blocks.filter(b => b.owner === g.selfParticipantId);
                      // Find buildings in same color group that we own all of
                      const colorGroups = {};
                      myBlocks.forEach(b => {
                        const color = b.color || b.group || "unknown";
                        if (!colorGroups[color]) colorGroups[color] = [];
                        colorGroups[color].push(b);
                      });
                      // Check which groups we fully own
                      for (const [color, blocks] of Object.entries(colorGroups)) {
                        // Check if all properties in this group are ours
                        const allInGroup = g.blocks.filter(b => (b.color || b.group) === color);
                        if (blocks.length === allInGroup.length && blocks.length > 0) {
                          blocks.forEach(b => {
                            const idx = g.blocks.indexOf(b);
                            if (b.level < 5) state.canUpgrade.push(idx);
                            if (b.level > 0) state.canDowngrade.push(idx);
                          });
                        }
                      }
                      // Mortgage options
                      myBlocks.forEach(b => {
                        const idx = g.blocks.indexOf(b);
                        if (!b.im && b.level === 0) state.canMortgage.push(idx);
                        if (b.im) state.canUnmortgage.push(idx);
                      });
                    }
                  }
                }
                return; // found it, stop walking
              }
            }
          }
          if (f.child) walk(f.child, depth + 1);
          if (f.sibling) walk(f.sibling, depth);
        };
        walk(fiber, 0);
      }
    } catch (e) {
      // Zustand store not accessible
    }

    return state;
  });
}

/* ================================================================
   决策引擎
   ================================================================ */

function decideAction(game) {
  const actions = [];

  // ── 1. JAIL ──
  if (game.myInJail) {
    // Strategy:
    // 1. If we have a pardon card → use it immediately
    // 2. If we have 3+ doubles → must pay (game rules)
    // 3. If we're rich ($800+) → pay $50 (time is money)
    // 4. If we own lots of properties and have $200+ → pay $50
    // 5. Otherwise → roll dice (free, 3 attempts)

    if (game.myPardonCards > 0 && game.canUsePardon) {
      actions.push({ priority: 1, action: "use-pardon-card", label: "使用赦免卡出狱" });
    } else if (game.doublesInARow >= 2 && game.canPayJail) {
      actions.push({ priority: 2, action: "pay-jail", label: "三次双骰，交$50出狱" });
    } else if (game.myMoney > 800 && game.canPayJail) {
      actions.push({ priority: 3, action: "pay-jail", label: "钱多($800+)，交$50出狱" });
    } else if (game.myProperties.length >= 3 && game.myMoney >= 200 && game.canPayJail) {
      actions.push({ priority: 4, action: "pay-jail", label: "地产多，交$50继续投资" });
    } else if (game.canRoll) {
      actions.push({ priority: 5, action: "roll-dice", label: "免费摇骰子出狱" });
    } else if (game.canPayJail) {
      actions.push({ priority: 6, action: "pay-jail", label: "只能交钱出狱" });
    }
  }

  // ── 2. ROLL DICE ──
  if (!game.myInJail && game.canRoll) {
    actions.push({ priority: 10, action: "roll-dice", label: "掷骰子" });
  }

  // ── 3. BUY PROPERTY ──
  if (game.canBuy) {
    if (game.myMoney >= 200) {
      actions.push({ priority: 15, action: "buy-property", label: "购买地产" });
    } else if (game.myMoney >= 60) {
      // Still buy if it's cheap or we have other properties
      if (game.myProperties.length > 0) {
        actions.push({ priority: 16, action: "buy-property", label: "购买地产(资金吃紧但已有资产)" });
      } else {
        actions.push({ priority: 17, action: "buy-property", label: "购买地产(最后机会)" });
      }
    } else {
      log("⚠ 现金不足 $60，跳过购买");
    }
  }

  // ── 4. AUCTION ──
  if (game.hasAuction && game.auctionCurrentBid > 0) {
    const maxBid = calcMaxBid(game);
    const nextBid = Math.min(game.auctionCurrentBid + 10, maxBid);
    if (nextBid <= game.myMoney && nextBid > game.auctionCurrentBid) {
      actions.push({ priority: 20, action: "auction-bid", amount: nextBid,
        label: `拍卖出价 $${nextBid} (当前 $${game.auctionCurrentBid})` });
    } else {
      log(`⚠ 拍卖超出预算 (最高 $${maxBid}, 当前 $${game.auctionCurrentBid})，放弃`);
    }
  }

  // ── 5. BUILD HOUSES ──
  if (game.canUpgrade.length > 0 && game.myMoney >= 400) {
    // Find the cheapest upgrade in a color group
    const cheapest = game.canUpgrade.sort((a, b) => a - b)[0];
    actions.push({ priority: 25, action: "upgrade", blockIndex: cheapest,
      label: `升级房屋 (block ${cheapest})` });
  }

  // ── 6. MORTGAGE if needed ──
  if (game.myMoney < 0 && game.canMortgage.length > 0) {
    actions.push({ priority: 30, action: "mortgage", blockIndex: game.canMortgage[0],
      label: `抵押地产 block ${game.canMortgage[0]} (现金不足)` });
  }

  // ── 7. END TURN ──
  if (game.canEndTurn && !game.canRoll && !game.canBuy && !game.hasAuction) {
    actions.push({ priority: 100, action: "end-turn", label: "结束回合" });
  } else if (game.canEndTurn && game.myMoney < 0 && !game.canMortgage.length) {
    // Forced end turn (bankrupt handling)
    actions.push({ priority: 99, action: "end-turn", label: "强制结束(负资产)" });
  }

  // Sort by priority
  actions.sort((a, b) => a.priority - b.priority);
  return actions[0] || null;
}

function calcMaxBid(game) {
  // If we own properties of the same color, bid more aggressively
  const myColors = new Set();
  game.myProperties.forEach(p => {
    const block = game.allProperties[p.index];
    if (block && block.color) myColors.add(block.color);
  });
  
  if (myColors.size > 0) return Math.floor(game.myMoney * 0.65); // Aggressive
  if (game.myProperties.length >= 3) return Math.floor(game.myMoney * 0.45); // Moderate
  if (game.myMoney > 1000) return Math.floor(game.myMoney * 0.3); // Conservative
  return Math.floor(game.myMoney * 0.2); // Very conservative
}

/* ================================================================
   执行引擎
   ================================================================ */

async function executeAction(page, action) {
  switch (action.action) {
    case "roll-dice":
      return await clickButton(page, ["roll the dice", "roll again", "roll"]);

    case "use-pardon-card":
      return await clickButton(page, ["pardon", "get out of jail", "use card"]);

    case "pay-jail":
      return await clickButton(page, ["pay", "prison", "jail", "bail"]);

    case "buy-property":
      return await clickButton(page, ["buy"]);

    case "auction-bid":
      // Click the bid button with the right amount
      return await clickBidButton(page, action.amount);

    case "upgrade":
      return await clickUpgradeButton(page, action.blockIndex);

    case "mortgage":
      return await clickMortgageButton(page, action.blockIndex);

    case "end-turn":
      return await clickButton(page, ["end turn"]);

    default:
      return null;
  }
}

function safeClick(el) {
  // Dispatch full mouse events for React SPAs
  ["mousedown", "mouseup", "click"].forEach(type => {
    el.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, view: window }));
  });
}

async function clickButton(page, matches) {
  return page.evaluate((m) => {
    const btns = document.querySelectorAll("button:not([disabled])");
    for (const btn of btns) {
      const t = (btn.textContent || "").toLowerCase();
      const a = (btn.getAttribute("aria-label") || "").toLowerCase();
      for (const s of m) {
        if (t.includes(s) || a.includes(s)) {
          btn.scrollIntoView({ block: "center" });
          ["mousedown","mouseup","click"].forEach(type => {
            btn.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, view: window }));
          });
          return s;
        }
      }
    }
    return null;
  }, matches);
}

async function clickBidButton(page, amount) {
  return page.evaluate((target) => {
    const btns = document.querySelectorAll("button:not([disabled])");
    let best = null, bestDiff = Infinity;
    for (const btn of btns) {
      const t = btn.textContent || "";
      const m = t.match(/\$(\d+)/);
      if (m) {
        const amt = parseInt(m[1]);
        const diff = Math.abs(amt - target);
        if (diff < bestDiff) {
          best = btn;
          bestDiff = diff;
        }
      }
    }
    if (best) {
      best.scrollIntoView({ block: "center" });
      ["mousedown","mouseup","click"].forEach(ev =>
        best.dispatchEvent(new MouseEvent(ev, { bubbles: true, cancelable: true, view: window }))
      );
      return true;
    }
    for (const btn of btns) {
      if (/\bbid\b/i.test(btn.textContent)) {
        ["mousedown","mouseup","click"].forEach(ev =>
          btn.dispatchEvent(new MouseEvent(ev, { bubbles: true, cancelable: true, view: window }))
        );
        return true;
      }
    }
    return false;
  }, amount);
}

async function clickUpgradeButton(page, blockIndex) {
  return page.evaluate((idx) => {
    const btns = document.querySelectorAll("button:not([disabled])");
    for (const btn of btns) {
      if (/build|upgrade|house/i.test(btn.textContent)) {
        ["mousedown","mouseup","click"].forEach(ev =>
          btn.dispatchEvent(new MouseEvent(ev, { bubbles: true, cancelable: true, view: window }))
        );
        return true;
      }
    }
    return false;
  }, blockIndex);
}

async function clickMortgageButton(page, blockIndex) {
  return page.evaluate((idx) => {
    const btns = document.querySelectorAll("button:not([disabled])");
    for (const btn of btns) {
      if (/mortgage/i.test(btn.textContent)) {
        ["mousedown","mouseup","click"].forEach(ev =>
          btn.dispatchEvent(new MouseEvent(ev, { bubbles: true, cancelable: true, view: window }))
        );
        return true;
      }
    }
    return false;
  }, blockIndex);
}

/* ================================================================
   主程序
   ================================================================ */

function getRoomUrl() {
  const arg = process.argv[2];
  if (!arg) return "https://richup.io/"; // Default: just go to lobby
  if (/^https?:\/\//.test(arg)) return arg;
  return `https://richup.io/room/${arg}`;
}

async function main() {
  console.log("╔══════════════════════════════════╗");
  console.log("║   Richup.io Bot v2 - 完整版     ║");
  console.log("╚══════════════════════════════════╝\n");

  let roomUrl = getRoomUrl();
  if (process.argv[2]) {
    console.log(`目标: ${roomUrl}`);
  } else {
    console.log("无链接参数，直接进入大厅自动匹配房间");
    console.log("也可以在 npm start 后加房间号: npm start <房间号>\n");
  }

  const browser = await puppeteer.launch({
    headless: false,
    args: [
      "--no-sandbox",
      "--window-size=1400,900",
      "--disable-blink-features=AutomationControlled",
      "--disable-features=IsolateOrigins,site-per-process",
      "--disable-web-security",
    ],
    defaultViewport: null,
    ignoreDefaultArgs: ["--enable-automation"],
  });

  const page = (await browser.pages())[0] || await browser.newPage();
  page.on("dialog", async d => await d.dismiss());

  log(`打开 ${roomUrl}`);
  await page.goto(roomUrl, { waitUntil: "domcontentloaded", timeout: 60000 });
  log("页面就绪，等待 React 渲染...");
  await sleep(5000);

  // ── Check what page landed on ──
  let pageState = await page.evaluate(() => {
    const text = document.body.innerText || "";
    if (text.includes("Loading game")) return "loading";
    if (text.includes("Join game") || text.includes("Join Game")) return "room-lobby";
    if (text.includes("Enter Game") || text.includes("Rule the economy")) return "main-lobby";
    if (text.includes("Game over")) return "game-over";
    if (text.includes("Roll the dice")) return "playing";
    return "unknown";
  });
  log(`页面状态: ${pageState}, URL: ${page.url()}`);

  // ── If redirected to main lobby, auto-enter a game ──
  if (pageState === "main-lobby") {
    log("⚠ 房间链接过期/被重定向到大厅，自动加入随机房间...");
    // Click "Enter Game" or "Play"
    const entered = await page.evaluate(() => {
      const btns = document.querySelectorAll("button");
      for (const b of btns) {
        const t = (b.textContent || "").trim();
        if (/^(Enter Game|Play)$/i.test(t)) {
          b.scrollIntoView({ block: "center" });
          ["mousedown","mouseup","click"].forEach(ev =>
            b.dispatchEvent(new MouseEvent(ev, { bubbles: true, cancelable: true, view: window }))
          );
          return true;
        }
      }
      return false;
    });
    if (entered) {
      log("已点击 Enter Game，等待进入房间...");
      // Wait for the room page to load
      for (let i = 0; i < 15; i++) {
        await sleep(2000);
        pageState = await page.evaluate(() => {
          const text = document.body.innerText || "";
          if (text.includes("Join game") || text.includes("Join Game")) return "room-lobby";
          if (text.includes("Loading game")) return "loading";
          return "waiting";
        });
        if (pageState === "room-lobby") break;
        log("  等待... " + pageState);
      }
    } else {
      log("未找到 Enter Game 按钮。请在浏览器中手动点击 Play/Enter Game。");
    }
  }

  // ── If still in loading, give it more time ──
  if (pageState === "loading") {
    log("等待页面加载完成...");
    for (let i = 0; i < 10; i++) {
      await sleep(3000);
      pageState = await page.evaluate(() => {
        const text = document.body.innerText || "";
        if (text.includes("Join game") || text.includes("Join Game")) return "room-lobby";
        if (text.includes("Enter Game")) return "main-lobby";
        if (text.includes("Roll the dice")) return "playing";
        if (text.includes("Loading game")) return "loading";
        return "ready";
      });
      log(`  状态: ${pageState}`);
      if (pageState !== "loading") break;
    }
  }

  // ── In room lobby: auto-join the game ──
  if (pageState === "room-lobby") {
    log("已在房间等候室，尝试自动加入...");
    // Set a random name
    const names = ["BotBuddy", "Mango", "Pixel", "Nova", "Zephyr", "Rocket"];
    const randomName = names[Math.floor(Math.random() * names.length)];
    try {
      await page.evaluate((name) => {
        // Type name
        const inputs = document.querySelectorAll("input");
        for (const inp of inputs) {
          if (inp.placeholder && /nick|name/i.test(inp.placeholder)) {
            inp.value = "";
            const nativeInputValueSetter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set;
            nativeInputValueSetter.call(inp, name);
            inp.dispatchEvent(new Event("input", { bubbles: true }));
            inp.dispatchEvent(new Event("change", { bubbles: true }));
            break;
          }
        }
      }, randomName);
      await sleep(500);

      // Select a random appearance (click on first available color)
      await page.evaluate(() => {
        const colorBtns = document.querySelectorAll('[class*="colorOption"], [role="radio"], button');
        for (const b of colorBtns) {
          if (!b.disabled && b.offsetParent !== null) {
            ["mousedown","mouseup","click"].forEach(ev =>
              b.dispatchEvent(new MouseEvent(ev, { bubbles: true, cancelable: true, view: window }))
            );
            break;
          }
        }
      });
      await sleep(500);

      // Click Join Game
      const joined = await page.evaluate(() => {
        const btns = document.querySelectorAll("button");
        for (const b of btns) {
          if (/Join game/i.test(b.textContent)) {
            b.scrollIntoView({ block: "center" });
            ["mousedown","mouseup","click"].forEach(ev =>
              b.dispatchEvent(new MouseEvent(ev, { bubbles: true, cancelable: true, view: window }))
            );
            return true;
          }
        }
        return false;
      });
      if (joined) {
        log(`已以 "${randomName}" 加入游戏!`);
      } else {
        log("未找到 Join Game 按钮。请在浏览器中手动点击 Join Game。");
      }
    } catch (e) {
      log(`自动加入失败: ${e.message}。请手动操作。`);
    }
  }

  console.log("=".repeat(50));
  console.log("  游戏开始后 Bot 自动操作");
  console.log("=".repeat(50));
  console.log("\n等待游戏开始...\n");

  // ── Wait for game start ──
  let ready = false;
  let waitTicks = 0;
  while (!ready) {
    await sleep(2000);
    waitTicks++;

    try {
      const canPlay = await page.evaluate(() => {
        const btns = document.querySelectorAll("button:not([disabled])");
        const texts = [...btns].map(b => (b.textContent || "").toLowerCase().trim());
        const playable = texts.some(t => /roll\s*(the\s*)?dice|end\s*turn/i.test(t));
        const lobby = texts.some(t => /join\s*game|start\s*game/i.test(t));
        const players = document.querySelectorAll("[data-participant-id]");
        return { playable, lobby, playerCount: players.length, buttons: texts.slice(0, 10) };
      });

      if (waitTicks % 5 === 0) {
        if (canPlay.lobby) {
          log(`等待中... ${canPlay.playerCount} 名玩家。等房主点击 Start Game。`);
        } else {
          log(`检测... 按钮: ${canPlay.buttons.join(", ") || "(无)"}`);
        }
      }

      if (canPlay.playable) {
        ready = true;
        log(`游戏开始! ${canPlay.playerCount} 名玩家。`);
      }
    } catch (e) {/* page may reload */}
  }

  log("自动模式 ON\n");
  let prevLabel = "";

  // Main loop
  while (true) {
    try {
      if ((await browser.pages()).length === 0) break;

      // Check game end — use evaluate with retry
      let ended = false;
      try {
        ended = await page.evaluate(() =>
          [...document.querySelectorAll("*")].some(e => e.textContent?.includes("Game over"))
        );
      } catch (e) {} // ignore evaluate errors during navigation

      if (ended) {
        log("游戏结束!");
        await sleep(5000);
        try { await clickButton(page, ["another game", "back to lobby"]); } catch (e) {}
        break;
      }

      // Read state and decide — with retry
      let game;
      try {
        game = await readGameState(page);
      } catch (e) {
        // Page reloading or navigating, skip this cycle
        await sleep(LOOP_DELAY);
        continue;
      }

      if (!game) { await sleep(LOOP_DELAY); continue; }

      const decision = decideAction(game);

      if (decision) {
        if (decision.label !== prevLabel) {
          log(decision.label);
          prevLabel = decision.label;
        }
        try {
          await executeAction(page, decision);
        } catch (e) {
          // Click might fail during UI transitions
        }
      }

    } catch (e) {
      // Full restart of an error loop — silently retry
    }

    await sleep(LOOP_DELAY);
  }

  log("Bot 停止。浏览器保持打开，Ctrl+C 退出。");
  await new Promise(() => {});
}

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

process.on("SIGINT", () => {
  console.log("\n[Bot] 退出");
  process.exit(0);
});

main().catch(e => { console.error("Fatal:", e.message); process.exit(1); });

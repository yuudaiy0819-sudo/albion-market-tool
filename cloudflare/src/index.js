const JSON_HEADERS = {
  "content-type": "application/json; charset=utf-8",
  "cache-control": "no-store",
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, POST, DELETE, OPTIONS",
  "access-control-allow-headers": "authorization, content-type"
};

const AODP_BASE = "https://east.albion-online-data.com/api/v2";
const ALLOWED_CITIES = new Set([
  "Bridgewatch",
  "Fort Sterling",
  "Lymhurst",
  "Martlock",
  "Thetford",
  "Caerleon",
  "Brecilien",
  "Black Market"
]);

function json(data, status = 200) {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: JSON_HEADERS
  });
}

function isAuthorized(request, env) {
  return Boolean(
    env.ADMIN_TOKEN &&
    request.headers.get("authorization") === `Bearer ${env.ADMIN_TOKEN}`
  );
}

async function sendDiscord(webhookUrl, content) {
  const response = await fetch(webhookUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ content })
  });

  if (!response.ok) {
    const detail = await response.text();
    throw new Error(`Discord webhook failed (${response.status}): ${detail.slice(0, 300)}`);
  }
}

function validItemId(value) {
  return typeof value === "string" &&
    value.length > 0 &&
    value.length <= 100 &&
    /^[A-Za-z0-9_@.-]+$/.test(value);
}

function validQuality(value) {
  const quality = Number(value);
  return Number.isInteger(quality) && quality >= 1 && quality <= 5;
}

function isFreshPriceDate(value) {
  if (!value || value.startsWith("0001-01-01")) return false;
  const timestamp = Date.parse(value);
  if (!Number.isFinite(timestamp)) return false;
  return Date.now() - timestamp <= 6 * 60 * 60 * 1000 &&
    timestamp <= Date.now() + 5 * 60 * 1000;
}


function orderbookOrders(record, keys) {
  for (const key of keys) {
    if (Array.isArray(record?.[key])) return record[key];
  }
  return null;
}

function orderAmount(order) {
  const amount = Number(order?.amount ?? order?.quantity ?? order?.volume ?? order?.count);
  return Number.isFinite(amount) && amount >= 0 ? amount : null;
}

function orderPrice(order) {
  const price = Number(order?.price ?? order?.unit_price ?? order?.unitPrice ?? order?.price_per_unit);
  return Number.isFinite(price) && price > 0 ? price : null;
}

function historyTimestamp(value) {
  if (typeof value === "number") {
    if (value > 600000000000000000) return (value - 621355968000000000) / 10000;
    if (value > 1000000000000) return value;
    return value * 1000;
  }
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

// One history + one order-book request per item/quality; reuse the result for all eight cities.
async function fetchLowStockData(itemId, quality) {
  const now = new Date();
  const start = new Date(now.getTime() - 7 * 86400000);
  const date = value => value.toISOString().slice(0, 10);
  const historyUrl = new URL(`${AODP_BASE}/stats/history/${encodeURIComponent(itemId)}.json`);
  historyUrl.searchParams.set("locations", [...ALLOWED_CITIES].join(","));
  historyUrl.searchParams.set("qualities", String(quality));
  historyUrl.searchParams.set("date", date(start));
  historyUrl.searchParams.set("end_date", date(now));
  historyUrl.searchParams.set("time-scale", "6");

  const orderbookUrl = new URL(`${AODP_BASE}/stats/orderbook/${encodeURIComponent(itemId)}.json`);
  orderbookUrl.searchParams.set("locations", [...ALLOWED_CITIES].join(","));
  orderbookUrl.searchParams.set("qualities", String(quality));

  const [historyResponse, orderbookResponse] = await Promise.all([
    fetch(historyUrl.toString(), { headers: { accept: "application/json" } }),
    fetch(orderbookUrl.toString(), { headers: { accept: "application/json" } })
  ]);
  if (!historyResponse.ok) throw new Error(`history HTTP ${historyResponse.status}`);
  if (!orderbookResponse.ok) throw new Error(`orderbook HTTP ${orderbookResponse.status}`);

  const historyPayload = await historyResponse.json();
  const orderbookPayload = await orderbookResponse.json();
  const historyRecords = Array.isArray(historyPayload) ? historyPayload :
    (historyPayload?.data || historyPayload?.series || []);
  const orderbookRecords = Array.isArray(orderbookPayload) ? orderbookPayload :
    (orderbookPayload?.data || orderbookPayload?.orderbooks || orderbookPayload?.orderBooks || []);

  const volumeByCity = new Map();
  for (const record of historyRecords) {
    const city = record.location || record.city || record.Location;
    if (!ALLOWED_CITIES.has(city) || Number(record.quality ?? record.Quality ?? quality) !== Number(quality)) continue;
    const points = Array.isArray(record.data) ? record.data : (record.Data || []);
    let count = 0;
    let known = 0;
    let priceTotal = 0;
    let priceCount = 0;
    for (const point of points) {
      const timestamp = historyTimestamp(point.timestamp ?? point.Timestamp);
      const raw = point.item_count ?? point.ItemCount;
      const value = raw == null ? null : Number(raw);
      if (timestamp === null || timestamp < start.getTime() || timestamp > now.getTime() + 3600000) continue;
      if (value !== null && Number.isFinite(value) && value >= 0) {
        count += value;
        known++;
      }
      const rawPrice = point.avg_price ?? point.AvgPrice ?? point.average_price ?? point.AveragePrice;
      const price = rawPrice == null ? null : Number(rawPrice);
      if (price !== null && Number.isFinite(price) && price > 0) {
        priceTotal += price;
        priceCount++;
      }
    }
    if (known > 0) {
      volumeByCity.set(city, {
        averageDaily: count / 7,
        buckets: known,
        averageSellPrice: priceCount > 0 ? priceTotal / priceCount : null
      });
    }
  }

  const stockByCity = new Map();
  for (const record of orderbookRecords) {
    const city = record.location || record.city || record.Location;
    if (!ALLOWED_CITIES.has(city) || Number(record.quality ?? record.Quality ?? quality) !== Number(quality)) continue;
    const sellOrders = orderbookOrders(record, ["sell_orders", "sellOrders", "asks", "sell"]);
    if (!sellOrders) continue; // Missing data is unknown, never zero stock.
    const quantities = sellOrders.map(orderAmount);
    if (quantities.some(value => value === null)) continue;
    const prices = sellOrders.map(orderPrice).filter(value => value !== null);
    stockByCity.set(city, {
      sellQuantity: quantities.reduce((sum, value) => sum + value, 0),
      lowestSellPrice: prices.length > 0 ? Math.min(...prices) : null
    });
  }

  const result = new Map();
  for (const city of ALLOWED_CITIES) {
    const volume = volumeByCity.get(city);
    const stock = stockByCity.get(city);
    if (volume && volume.buckets >= 2 && stock !== undefined) {
      result.set(city, {
        averageDaily: volume.averageDaily,
        sellQuantity: stock.sellQuantity,
        lowestSellPrice: stock.lowestSellPrice,
        averageSellPrice: volume.averageSellPrice,
        buckets: volume.buckets
      });
    }
  }
  return result;
}

async function getEnabledRules(db) {
  const result = await db.prepare(
    "SELECT * FROM watch_rules WHERE enabled = 1 ORDER BY created_at ASC"
  ).all();
  return result.results || [];
}


async function getPriceBaseline(db, itemId, city, quality, side, excludeDate) {
  const column = side === "sell" ? "sell_price_min" : "buy_price_max";
  const dateColumn = side === "sell" ? "sell_price_min_date" : "buy_price_max_date";
  const result = await db.prepare(
    `SELECT ${column} AS price, ${dateColumn} AS price_date
     FROM price_observations
     WHERE item_id = ? AND city = ? AND quality = ?
       AND ${column} IS NOT NULL
       AND datetime(observed_at) >= datetime('now', '-24 hours')
       AND ${dateColumn} <> ?
     ORDER BY observed_at DESC, id DESC
     LIMIT 96`
  ).bind(itemId, city, Number(quality), excludeDate).all();

  // Repeated polling of the same AODP timestamp must not inflate sample size.
  const unique = new Map();
  for (const row of result.results || []) {
    const price = Number(row.price);
    if (!row.price_date || !Number.isFinite(Date.parse(row.price_date)) ||
        !Number.isFinite(price) || price <= 0) continue;
    if (!unique.has(row.price_date)) unique.set(row.price_date, price);
  }
  const values = [...unique.values()].sort((a, b) => a - b);
  if (!values.length) return { median: null, samples: 0 };
  const middle = Math.floor(values.length / 2);
  return {
    median: values.length % 2 ? values[middle] : (values[middle - 1] + values[middle]) / 2,
    samples: values.length
  };
}

function assessPriceConfidence(currentBuy, currentSell, buyBaseline, sellBaseline) {
  if (buyBaseline.samples < 3 || sellBaseline.samples < 3 ||
      !buyBaseline.median || !sellBaseline.median) {
    return {
      label: "判定材料不足",
      detail: "過去24時間の比較可能な観測が各側3件未満のため、信頼度は未確定です。"
    };
  }
  const buyDeviation = (currentBuy / buyBaseline.median - 1) * 100;
  const sellDeviation = (currentSell / sellBaseline.median - 1) * 100;
  const maxDeviation = Math.max(Math.abs(buyDeviation), Math.abs(sellDeviation));
  const label = maxDeviation <= 15 ? "良好" : maxDeviation <= 30 ? "やや乖離" : "大きく乖離・要確認";
  const signed = value => (value > 0 ? "+" : "") + value.toFixed(1) + "%";
  return {
    label,
    detail: `購入側中央値比 ${signed(buyDeviation)} / 売却側中央値比 ${signed(sellDeviation)}（各${buyBaseline.samples}件・${sellBaseline.samples}件）`
  };
}

async function sendDailyHealthReport(env) {
  if (!env.DISCORD_WEBHOOK_URL) {
    console.error("Daily health report skipped: Discord webhook is not configured");
    return { sent: false, reason: "discord_not_configured" };
  }

  const checkedAt = new Date().toISOString();
  let databaseStatus = "正常";
  let enabledRules = 0;
  let observations24h = 0;
  let alerts24h = 0;
  let latestObservation = "記録なし";
  let checks = [];
  const citySummary = new Map();
  let detail = "";

  try {
    const [rules, observations, observationCount, alerts, latest] = await Promise.all([
      getEnabledRules(env.DB),
      env.DB.prepare(
        "SELECT item_id, city, quality, " +
        "MAX(observed_at) AS latest_observed_at, " +
        "MAX(sell_price_min_date) AS latest_sell_source_at, " +
        "MAX(buy_price_max_date) AS latest_buy_source_at " +
        "FROM price_observations " +
        "WHERE datetime(observed_at) >= datetime('now', '-24 hours') " +
        "GROUP BY item_id, city, quality"
      ).all(),
      env.DB.prepare(
        "SELECT COUNT(*) AS count FROM price_observations WHERE datetime(observed_at) >= datetime('now', '-24 hours')"
      ).first(),
      env.DB.prepare(
        "SELECT COUNT(*) AS count FROM alert_events WHERE datetime(created_at) >= datetime('now', '-24 hours')"
      ).first(),
      env.DB.prepare("SELECT MAX(observed_at) AS latest FROM price_observations").first()
    ]);

    enabledRules = rules.length;
    observations24h = Number(observationCount?.count || 0);
    alerts24h = Number(alerts?.count || 0);
    latestObservation = latest?.latest || "記録なし";

    const observationByKey = new Map(
      (observations.results || []).map(row => [
        row.item_id + "|" + row.city + "|" + Number(row.quality),
        row
      ])
    );
    const now = Date.now();
    const staleAfterMs = 3 * 60 * 60 * 1000;

    for (const rule of rules) {
      const expectedSides = [
        { city: rule.buy_city, sourceField: "latest_sell_source_at", side: "仕入れ側の売却注文" },
        { city: rule.sell_city, sourceField: "latest_buy_source_at", side: "売却側の購入注文" }
      ];

      for (const expected of expectedSides) {
        const key = rule.item_id + "|" + expected.city + "|" + Number(rule.quality);
        const row = observationByKey.get(key);
        const rawDate = row?.[expected.sourceField];
        const timestamp = rawDate && !String(rawDate).startsWith("0001-01-01")
          ? Date.parse(rawDate)
          : NaN;
        let state = "正常";
        let ageMinutes = null;

        if (!Number.isFinite(timestamp) || timestamp > now + 5 * 60 * 1000) {
          state = "未観測";
        } else {
          ageMinutes = Math.max(0, Math.round((now - timestamp) / 60000));
          if (now - timestamp > staleAfterMs) state = "古い";
        }

        checks.push({
          itemName: rule.item_name || rule.item_id,
          city: expected.city,
          quality: Number(rule.quality),
          side: expected.side,
          state,
          ageMinutes
        });

        if (!citySummary.has(expected.city)) {
          citySummary.set(expected.city, { normal: 0, stale: 0, missing: 0 });
        }
        const summary = citySummary.get(expected.city);
        if (state === "正常") summary.normal++;
        else if (state === "古い") summary.stale++;
        else summary.missing++;
      }
    }

    if (enabledRules === 0) {
      databaseStatus = "監視対象なし";
      detail = "有効な監視ルールがないため、価格データの鮮度を判定できません。";
    } else {
      const staleCount = checks.filter(check => check.state === "古い").length;
      const missingCount = checks.filter(check => check.state === "未観測").length;
      if (staleCount > 0 || missingCount > 0) {
        databaseStatus = "要確認";
        detail = "監視対象 " + checks.length + "件のうち、古いデータ " +
          staleCount + "件・未観測 " + missingCount + "件です。";
      }
    }
  } catch (error) {
    databaseStatus = "異常";
    detail = "D1集計に失敗しました: " + error.message;
  }

  const status = databaseStatus === "正常" ? "✅" : databaseStatus === "監視対象なし" ? "ℹ️" : "⚠️";
  const cityLines = [...citySummary.entries()].map(([city, counts]) =>
    city + "：正常 " + counts.normal + " / 古い " + counts.stale + " / 未観測 " + counts.missing
  );
  const warningLines = checks
    .filter(check => check.state !== "正常")
    .slice(0, 8)
    .map(check =>
      "・" + check.itemName + " T" + check.quality + " / " + check.city + " / " +
      check.side + "：" + check.state +
      (check.ageMinutes !== null ? "（約" + check.ageMinutes + "分前）" : "")
    );

  const message = [
    "🩺 **Albion Market Tool 日次ヘルスレポート**",
    "判定：" + status + " " + databaseStatus,
    "確認時刻：" + checkedAt,
    "有効な監視ルール：" + enabledRules + "件",
    "過去24時間の価格観測：" + observations24h + "件",
    "過去24時間の通知：" + alerts24h + "件",
    "最終観測記録：" + latestObservation,
    "【監視対象の都市別データ鮮度】",
    ...(cityLines.length ? cityLines : ["対象都市なし"]),
    ...(detail ? ["注意：" + detail] : []),
    ...(warningLines.length ? ["【要確認の対象】", ...warningLines] : []),
    "※監視ルールに登録されたアイテム・都市のみを確認しています。AODPの観測データであり、全市場データや全取引を保証するものではありません。"
  ].join("\n");

  await sendDiscord(env.DISCORD_WEBHOOK_URL, message);
  return {
    sent: true,
    databaseStatus,
    enabledRules,
    observations24h,
    alerts24h,
    checkedSides: checks.length,
    staleSides: checks.filter(check => check.state === "古い").length,
    missingSides: checks.filter(check => check.state === "未観測").length
  };
}

async function pollMarketData(env) {
  if (!env.DB) throw new Error("D1 database binding DB is missing");

  const rules = await getEnabledRules(env.DB);
  if (rules.length === 0) {
    return { ok: true, rules: 0, pricesFetched: 0, observationsSaved: 0, message: "No enabled watch rules" };
  }

  const itemIds = [...new Set(rules.map(rule => rule.item_id))];
  const cities = [...new Set(rules.flatMap(rule => [rule.buy_city, rule.sell_city]))];
  const qualities = [...new Set(rules.map(rule => Number(rule.quality)))];

  let pricesFetched = 0;
  let observationsSaved = 0;
  const errors = [];

  // Keep each request comfortably below the API URL length limit.
  for (let offset = 0; offset < itemIds.length; offset += 20) {
    const batchIds = itemIds.slice(offset, offset + 20);
    const itemPath = batchIds.map(id => encodeURIComponent(id)).join(",");
    const apiUrl = new URL(`${AODP_BASE}/stats/prices/${itemPath}.json`);
    apiUrl.searchParams.set("locations", cities.join(","));
    apiUrl.searchParams.set("qualities", qualities.join(","));

    let response;
    try {
      response = await fetch(apiUrl.toString(), {
        headers: { "accept": "application/json" }
      });
    } catch (error) {
      errors.push(`AODP request failed: ${error.message}`);
      continue;
    }

    if (!response.ok) {
      errors.push(`AODP returned HTTP ${response.status}`);
      continue;
    }

    let rows;
    try {
      rows = await response.json();
    } catch {
      errors.push("AODP returned invalid JSON");
      continue;
    }

    if (!Array.isArray(rows)) {
      errors.push("AODP response was not an array");
      continue;
    }

    pricesFetched += rows.length;
    const relevant = rows.filter(row =>
      batchIds.includes(row.item_id) &&
      cities.includes(row.city) &&
      qualities.includes(Number(row.quality))
    );

    for (const row of relevant) {
      await env.DB.prepare(
        `INSERT INTO price_observations
          (item_id, city, quality, sell_price_min, buy_price_max,
           sell_price_min_date, buy_price_max_date, observed_at, source)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).bind(
        row.item_id,
        row.city,
        Number(row.quality),
        row.sell_price_min > 0 ? Number(row.sell_price_min) : null,
        row.buy_price_max > 0 ? Number(row.buy_price_max) : null,
        row.sell_price_min_date || null,
        row.buy_price_max_date || null,
        new Date().toISOString(),
        "AODP East"
      ).run();
      observationsSaved++;
    }
  }

  let alertsSent = 0;
  const alertErrors = [];
  const lowStockCache = new Map();
  for (const rule of rules) {
    const key = `${rule.item_id}|${Number(rule.quality)}`;
    if (!lowStockCache.has(key)) {
      try {
        lowStockCache.set(key, await fetchLowStockData(rule.item_id, Number(rule.quality)));
      } catch (error) {
        lowStockCache.set(key, null);
        alertErrors.push(`Low-stock data ${key}: ${error.message}`);
      }
    }
  }

  if (env.DISCORD_WEBHOOK_URL) {
    for (const rule of rules) {
      try {
        // Buy in buy_city from sell orders; sell in sell_city into buy orders.
        const [buyResult, sellResult] = await Promise.all([
          env.DB.prepare(
            `SELECT sell_price_min, sell_price_min_date, observed_at
             FROM price_observations
             WHERE item_id = ? AND city = ? AND quality = ? AND sell_price_min IS NOT NULL
             ORDER BY observed_at DESC, id DESC LIMIT 2`
          ).bind(rule.item_id, rule.buy_city, Number(rule.quality)).all(),
          env.DB.prepare(
            `SELECT buy_price_max, buy_price_max_date, observed_at
             FROM price_observations
             WHERE item_id = ? AND city = ? AND quality = ? AND buy_price_max IS NOT NULL
             ORDER BY observed_at DESC, id DESC LIMIT 1`
          ).bind(rule.item_id, rule.sell_city, Number(rule.quality)).all()
        ]);

        const buyRows = buyResult.results || [];
        const sellRow = (sellResult.results || [])[0];
        const buyRow = buyRows[0];

        // Do not alert from stale or missing market observations.
        const isRecent = value => {
          if (!value || value.startsWith("0001-01-01")) return false;
          const timestamp = Date.parse(value);
          return Number.isFinite(timestamp) &&
            Date.now() - timestamp <= 60 * 60 * 1000 &&
            timestamp <= Date.now() + 5 * 60 * 1000;
        };

        const isCoolingDown = async alertType => {
          const recent = await env.DB.prepare(
            `SELECT COUNT(*) AS count FROM alert_events
             WHERE watch_rule_id = ? AND alert_type = ?
             AND created_at >= datetime('now', '-60 minutes')`
          ).bind(rule.id, alertType).first();
          return Number(recent?.count || 0) > 0;
        };

        const itemName = rule.item_name || rule.item_id;
        const qualityLabel = `品質 ${rule.quality}`;

        // Check sell-order stock in every supported city. AODP item_count is an
        // observed-volume indicator, not a complete record of completed trades.
        const lowStockCities = lowStockCache.get(`${rule.item_id}|${Number(rule.quality)}`);
        if (lowStockCities) {
          for (const [city, stock] of lowStockCities.entries()) {
            if (stock.averageDaily <= 0 || stock.sellQuantity > stock.averageDaily * 0.10) continue;
            const recentCityAlert = await env.DB.prepare(
              `SELECT COUNT(*) AS count FROM alert_events e
               INNER JOIN watch_rules w ON w.id = e.watch_rule_id
               WHERE w.item_id = ? AND w.quality = ? AND e.alert_type = 'low_sell_stock'
               AND e.message LIKE ? AND e.created_at >= datetime('now', '-60 minutes')`
            ).bind(rule.item_id, Number(rule.quality), `%都市：${city}%`).first();
            if (Number(recentCityAlert?.count || 0) > 0) continue;

            const message =
              `📦 **Albion売却注文の在庫不足の可能性**\n` +
              `アイテム：${itemName}（${qualityLabel}）\n` +
              `都市：${city}\n` +
              `現在の売却注文数量：${Math.round(stock.sellQuantity).toLocaleString()} 個\n` +
              `過去7日間の1日平均数量目安：${Math.round(stock.averageDaily).toLocaleString()} 個\n` +
              `平均比：${(stock.sellQuantity / stock.averageDaily * 100).toFixed(1)}%（通知基準：10%以下）\n` +
              `現在の最安売却価格：${stock.lowestSellPrice !== null ? stock.lowestSellPrice.toLocaleString() + " シルバー" : "取得できず"}\n` +
              `過去7日間の平均売却注文価格：${stock.averageSellPrice !== null ? Math.round(stock.averageSellPrice).toLocaleString() + " シルバー" : "取得できず"}\n` +
              `価格差：${stock.lowestSellPrice !== null && stock.averageSellPrice > 0 ? ((stock.lowestSellPrice - stock.averageSellPrice) / stock.averageSellPrice * 100 >= 0 ? "+" : "") + ((stock.lowestSellPrice - stock.averageSellPrice) / stock.averageSellPrice * 100).toFixed(1) + "%" : "比較できず"}（現在価格と7日平均の比較）\n` +
              `※AODPの観測データによる参考値です。全取引・全注文を保証するものではありません。`;
            await sendDiscord(env.DISCORD_WEBHOOK_URL, message);
            await env.DB.prepare(
              `INSERT INTO alert_events
                (watch_rule_id, alert_type, message, source_observed_at, delivered_at)
               VALUES (?, 'low_sell_stock', ?, ?, ?)`
            ).bind(rule.id, message, new Date().toISOString(), new Date().toISOString()).run();
            alertsSent++;
          }
        }

        if (
          buyRow && sellRow &&
          Number(buyRow.sell_price_min) > 0 &&
          Number(sellRow.buy_price_max) > 0 &&
          isRecent(buyRow.sell_price_min_date) &&
          isRecent(sellRow.buy_price_max_date)
        ) {
          const buyPrice = Number(buyRow.sell_price_min);
          const sellPrice = Number(sellRow.buy_price_max);
          const spread = sellPrice - buyPrice;
          const threshold = Number(rule.min_spread || 0);
          // Instant buy from an existing sell order has no setup fee.
          // Instant sell into an existing buy order pays sales tax only.
          // Default is 4% for Premium; override with MARKET_SALES_TAX_RATE if needed.
          const configuredTaxRate = Number(env.MARKET_SALES_TAX_RATE ?? 4);
          const salesTaxRate = Number.isFinite(configuredTaxRate) &&
            configuredTaxRate >= 0 && configuredTaxRate <= 100
            ? configuredTaxRate
            : 4;
          const salesTax = Math.round(sellPrice * salesTaxRate / 100);
          const netProfit = sellPrice - salesTax - buyPrice;
          const profitRate = buyPrice > 0 ? (netProfit / buyPrice) * 100 : 0;

          if (spread >= threshold && !(await isCoolingDown("spread"))) {
            const [buyBaseline, sellBaseline] = await Promise.all([
              getPriceBaseline(env.DB, rule.item_id, rule.buy_city, rule.quality, "sell", buyRow.sell_price_min_date),
              getPriceBaseline(env.DB, rule.item_id, rule.sell_city, rule.quality, "buy", sellRow.buy_price_max_date)
            ]);
            const confidence = assessPriceConfidence(buyPrice, sellPrice, buyBaseline, sellBaseline);
            const message =
              `📈 **Albion価格差アラート**\n` +
              `アイテム：${itemName}（${qualityLabel}）\n` +
              `購入：${rule.buy_city} / ${buyPrice.toLocaleString()}\n` +
              `売却：${rule.sell_city} / ${sellPrice.toLocaleString()}\n` +
              `価格差：${spread.toLocaleString()}\n` +
              `販売税（${salesTaxRate}%）：-${salesTax.toLocaleString()}\n` +
              `**税引後利益：${netProfit.toLocaleString()} シルバー（${profitRate.toFixed(2)}%）**\n` +
              `過去24時間の価格履歴との整合性：${confidence.label}\n` +
              `${confidence.detail}\n` +
              `※履歴との整合性は利益の確実性を示しません。既存注文への即時購入・即時売却を想定し、輸送コスト・価格変動は含みません。\n` +
              `（価格差の設定値：${threshold.toLocaleString()}以上）`;
            await sendDiscord(env.DISCORD_WEBHOOK_URL, message);
            await env.DB.prepare(
              `INSERT INTO alert_events
                (watch_rule_id, alert_type, message, buy_price, sell_price, spread, source_observed_at, delivered_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
            ).bind(
              rule.id, "spread", message, buyPrice, sellPrice, spread,
              new Date().toISOString(), new Date().toISOString()
            ).run();
            alertsSent++;
          }
        }

        // Notify when the price to buy from sell orders in buy_city falls.
        if (Number(rule.notify_on_buy_price_drop ?? 1) === 1 && buyRows.length >= 2) {
          const current = buyRows[0];
          const previous = buyRows[1];
          const currentPrice = Number(current.sell_price_min);
          const previousPrice = Number(previous.sell_price_min);

          if (
            currentPrice > 0 && previousPrice > 0 &&
            currentPrice < previousPrice &&
            isRecent(current.sell_price_min_date) &&
            isRecent(previous.sell_price_min_date) &&
            current.sell_price_min_date !== previous.sell_price_min_date &&
            !(await isCoolingDown("buy_price_drop"))
          ) {
            const drop = previousPrice - currentPrice;
            const message =
              `📉 **Albion購入価格の下落通知**\n` +
              `アイテム：${itemName}（${qualityLabel}）\n` +
              `都市：${rule.buy_city}\n` +
              `価格：${previousPrice.toLocaleString()} → **${currentPrice.toLocaleString()}**\n` +
              `下落：${drop.toLocaleString()}`;
            await sendDiscord(env.DISCORD_WEBHOOK_URL, message);
            await env.DB.prepare(
              `INSERT INTO alert_events
                (watch_rule_id, alert_type, message, buy_price, source_observed_at, delivered_at)
               VALUES (?, ?, ?, ?, ?, ?)`
            ).bind(
              rule.id, "buy_price_drop", message, currentPrice,
              current.sell_price_min_date, new Date().toISOString()
            ).run();
            alertsSent++;
          }
        }
      } catch (error) {
        alertErrors.push(`Rule ${rule.id}: ${error.message}`);
      }
    }
  } else {
    alertErrors.push("DISCORD_WEBHOOK_URL is not configured");
  }

  return {
    ok: errors.length === 0 && alertErrors.length === 0,
    rules: rules.length,
    pricesFetched,
    observationsSaved,
    alertsSent,
    errors: [...errors, ...alertErrors]
  };
}


function csharpTicksToIso(value) {
  const ticks = Number(value);
  if (!Number.isFinite(ticks) || ticks <= 621355968000000000) return null;
  const milliseconds = (ticks - 621355968000000000) / 10000;
  const date = new Date(milliseconds);
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

function isValidFeedNumber(value) {
  return value !== null && value !== undefined &&
    !(typeof value === "string" && value.trim() === "") &&
    Number.isFinite(Number(value));
}

async function ingestMarketFeedBatch(request, env) {
  if (!env.MARKET_INGEST_TOKEN) {
    return json({ error: "Market feed ingestion is not configured" }, 503);
  }
  if (request.headers.get("authorization") !== `Bearer ${env.MARKET_INGEST_TOKEN}`) {
    return json({ error: "Unauthorized" }, 401);
  }
  if (!env.DB) {
    return json({ error: "Market feed database is not configured" }, 503);
  }

  let body;
  try {
    const rawBody = await request.text();
    if (new TextEncoder().encode(rawBody).byteLength > 1000000) {
      return json({ error: "Request body exceeds 1 MB" }, 413);
    }
    body = JSON.parse(rawBody);
  } catch {
    return json({ error: "Request body must be valid JSON" }, 400);
  }
  if (!Array.isArray(body?.events) || body.events.length < 1 || body.events.length > 100) {
    return json({ error: "events must contain between 1 and 100 records" }, 400);
  }

  const receivedAt = new Date().toISOString();
  const statements = [];
  for (const event of body.events) {
    const subject = event?.subject;
    const payload = event?.payload;
    const eventKey = event?.event_id;
    if (typeof eventKey !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(eventKey)) {
      return json({ error: "Each event must include a valid event_id UUID" }, 400);
    }
    if (event?.received_at !== undefined &&
        (typeof event.received_at !== "string" || !Number.isFinite(Date.parse(event.received_at)))) {
      return json({ error: "Each event must include a valid received_at timestamp" }, 400);
    }
    const collectorReceivedAt = event?.received_at ?? receivedAt;
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
      return json({ error: "Each event payload must be a JSON object" }, 400);
    }

    let eventType;
    let itemId = null;
    let albionId = null;
    let locationId = null;
    let quality = null;
    let enchantment = null;
    let orderId = null;
    let auctionType = null;
    let unitPrice = null;
    let amount = null;
    let timescale = null;
    let historyPoints = null;
    let sourceTime = null;

    if (subject === "marketorders.deduped") {
      eventType = "market_order";
      if (typeof payload.ItemTypeId !== "string" || !payload.ItemTypeId ||
          payload.ItemTypeId.length > 100 ||
          payload.LocationId === undefined || payload.LocationId === null ||
          String(payload.LocationId).trim() === "" || String(payload.LocationId).length > 80 ||
          !isValidFeedNumber(payload.QualityLevel) ||
          !Number.isInteger(Number(payload.QualityLevel)) ||
          Number(payload.QualityLevel) < 1 || Number(payload.QualityLevel) > 5 ||
          !isValidFeedNumber(payload.UnitPriceSilver) ||
          !Number.isSafeInteger(Number(payload.UnitPriceSilver)) || Number(payload.UnitPriceSilver) < 0 ||
          !isValidFeedNumber(payload.Amount) ||
          !Number.isSafeInteger(Number(payload.Amount)) || Number(payload.Amount) < 0 ||
          !isValidFeedNumber(payload.EnchantmentLevel ?? 0) ||
          !Number.isInteger(Number(payload.EnchantmentLevel ?? 0)) ||
          Number(payload.EnchantmentLevel ?? 0) < 0 || Number(payload.EnchantmentLevel ?? 0) > 4 ||
          !isValidFeedNumber(payload.Id) ||
          !Number.isSafeInteger(Number(payload.Id)) || Number(payload.Id) < 0) {
        return json({ error: "Invalid market order payload" }, 400);
      }
      itemId = payload.ItemTypeId.slice(0, 100);
      locationId = String(payload.LocationId).slice(0, 80);
      quality = Number(payload.QualityLevel);
      enchantment = Number(payload.EnchantmentLevel ?? 0);
      orderId = payload.Id == null ? null : String(payload.Id).slice(0, 100);
      auctionType = typeof payload.AuctionType === "string" ? payload.AuctionType.slice(0, 30) : null;
      unitPrice = Number(payload.UnitPriceSilver);
      amount = Number(payload.Amount);
    } else if (subject === "markethistories.deduped") {
      eventType = "market_history";
      const points = payload.MarketHistories;
      if (payload.LocationId === undefined || payload.LocationId === null ||
          String(payload.LocationId).trim() === "" || String(payload.LocationId).length > 80 ||
          !isValidFeedNumber(payload.AlbionId) || !Number.isSafeInteger(Number(payload.AlbionId)) ||
          Number(payload.AlbionId) < 0 ||
          !isValidFeedNumber(payload.QualityLevel) || !Number.isInteger(Number(payload.QualityLevel)) ||
          Number(payload.QualityLevel) < 1 || Number(payload.QualityLevel) > 5 ||
          !isValidFeedNumber(payload.Timescale) || !Number.isInteger(Number(payload.Timescale)) ||
          Number(payload.Timescale) < 0 || Number(payload.Timescale) > 2 ||
          !Array.isArray(points) || points.length > 10000) {
        return json({ error: "Invalid market history payload" }, 400);
      }
      for (const point of points) {
        if (!point || typeof point !== "object" || Array.isArray(point) ||
            !isValidFeedNumber(point.ItemAmount) || Number(point.ItemAmount) < 0 ||
            !isValidFeedNumber(point.SilverAmount) || Number(point.SilverAmount) < 0 ||
            !isValidFeedNumber(point.Timestamp) || Number(point.Timestamp) <= 0) {
          return json({ error: "Invalid market history point" }, 400);
        }
      }
      albionId = Number(payload.AlbionId);
      locationId = String(payload.LocationId).slice(0, 80);
      quality = Number(payload.QualityLevel);
      timescale = Number(payload.Timescale);
      historyPoints = points.length;
      const timestamps = points.map(point => csharpTicksToIso(point?.Timestamp)).filter(Boolean);
      sourceTime = timestamps.length ? timestamps.sort().at(-1) : null;
    } else {
      return json({ error: "Unsupported market feed subject" }, 400);
    }

    statements.push(env.DB.prepare(
      `INSERT OR IGNORE INTO market_feed_events
        (event_key, event_type, source_subject, received_at, collector_received_at, source_time,
         item_id, albion_id, location_id, quality, enchantment, order_id, auction_type,
         unit_price_silver, amount, timescale, history_points, payload_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).bind(
      eventKey, eventType, subject, receivedAt, collectorReceivedAt, sourceTime,
      itemId, albionId, locationId, quality, enchantment, orderId, auctionType,
      unitPrice, amount, timescale, historyPoints, JSON.stringify(payload)
    ));
  }

  const results = await env.DB.batch(statements);
  const inserted = results.reduce((sum, result) => sum + Number(result.meta?.changes || 0), 0);
  return json({
    ok: true,
    received: body.events.length,
    inserted,
    duplicates: body.events.length - inserted,
    receivedAt
  });
}

async function buildMarketFeedHealth(env) {
  if (!env.DB) throw new Error("D1 database binding DB is missing");
  const [summary, byType] = await Promise.all([
    env.DB.prepare(
      `SELECT COUNT(*) AS totalEvents,
              SUM(CASE WHEN datetime(received_at) >= datetime('now', '-24 hours') THEN 1 ELSE 0 END) AS eventsLast24h,
              MAX(received_at) AS latestReceivedAt,
              MAX(collector_received_at) AS latestCollectorReceivedAt,
              COUNT(DISTINCT location_id) AS observedLocationIds
       FROM market_feed_events`
    ).first(),
    env.DB.prepare(
      `SELECT event_type, COUNT(*) AS total,
              SUM(CASE WHEN datetime(received_at) >= datetime('now', '-24 hours') THEN 1 ELSE 0 END) AS last24h
       FROM market_feed_events GROUP BY event_type ORDER BY event_type`
    ).all()
  ]);
  return {
    ok: true,
    checkedAt: new Date().toISOString(),
    scope: "observed_aodp_asia_feed",
    totalEvents: Number(summary?.totalEvents || 0),
    eventsLast24h: Number(summary?.eventsLast24h || 0),
    latestReceivedAt: summary?.latestReceivedAt || null,
    latestCollectorReceivedAt: summary?.latestCollectorReceivedAt || null,
    observedLocationIds: Number(summary?.observedLocationIds || 0),
    byType: byType.results || []
  };
}

async function buildPublicMarketHealth(env) {
  if (!env.DB) throw new Error("D1 database binding DB is missing");

  const rules = await getEnabledRules(env.DB);
  if (rules.length === 0) {
    return {
      ok: true,
      checkedAt: new Date().toISOString(),
      scope: "enabled_watch_rules_only",
      status: "no_monitors",
      enabledRules: 0,
      thresholdMinutes: 180,
      cities: []
    };
  }

  const observations = await env.DB.prepare(
    "SELECT item_id, city, quality, " +
    "MAX(sell_price_min_date) AS latest_sell_source_at, " +
    "MAX(buy_price_max_date) AS latest_buy_source_at " +
    "FROM price_observations " +
    "WHERE datetime(observed_at) >= datetime('now', '-24 hours') " +
    "GROUP BY item_id, city, quality"
  ).all();

  const byKey = new Map(
    (observations.results || []).map(row => [
      row.item_id + "|" + row.city + "|" + Number(row.quality),
      row
    ])
  );
  const byCity = new Map();
  const now = Date.now();
  const staleAfterMs = 3 * 60 * 60 * 1000;

  for (const rule of rules) {
    const sides = [
      { city: rule.buy_city, field: "latest_sell_source_at" },
      { city: rule.sell_city, field: "latest_buy_source_at" }
    ];

    for (const side of sides) {
      const key = rule.item_id + "|" + side.city + "|" + Number(rule.quality);
      const rawDate = byKey.get(key)?.[side.field];
      const timestamp = rawDate && !String(rawDate).startsWith("0001-01-01")
        ? Date.parse(rawDate)
        : NaN;
      let state = "normal";

      if (!Number.isFinite(timestamp) || timestamp > now + 5 * 60 * 1000) {
        state = "missing";
      } else if (now - timestamp > staleAfterMs) {
        state = "stale";
      }

      if (!byCity.has(side.city)) {
        byCity.set(side.city, {
          city: side.city,
          normal: 0,
          stale: 0,
          missing: 0,
          latestSourceAt: null
        });
      }
      const city = byCity.get(side.city);
      city[state]++;
      if (Number.isFinite(timestamp) && timestamp <= now + 5 * 60 * 1000) {
        if (!city.latestSourceAt || timestamp > Date.parse(city.latestSourceAt)) {
          city.latestSourceAt = new Date(timestamp).toISOString();
        }
      }
    }
  }

  const cities = [...byCity.values()].sort(
    (a, b) => [...ALLOWED_CITIES].indexOf(a.city) - [...ALLOWED_CITIES].indexOf(b.city)
  ).map(city => ({
    ...city,
    status: city.missing > 0 ? "missing" : city.stale > 0 ? "stale" : "normal"
  }));

  return {
    ok: true,
    checkedAt: new Date().toISOString(),
    scope: "enabled_watch_rules_only",
    status: cities.some(city => city.status !== "normal") ? "attention" : "normal",
    enabledRules: rules.length,
    thresholdMinutes: 180,
    cities
  };
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: JSON_HEADERS });
    }

    if (request.method === "GET" && url.pathname === "/health") {
      return json({
        ok: true,
        service: "albion-market-monitor",
        region: "east",
        timestamp: new Date().toISOString(),
        databaseConfigured: Boolean(env.DB),
        discordConfigured: Boolean(env.DISCORD_WEBHOOK_URL),
        adminTokenConfigured: Boolean(env.ADMIN_TOKEN)
      });
    }

    if (request.method === "POST" && url.pathname === "/internal/market-feed/batch") {
      try {
        return await ingestMarketFeedBatch(request, env);
      } catch (error) {
        console.error("Market feed ingestion failed", error);
        return json({ error: "Market feed ingestion failed" }, 500);
      }
    }

    if (request.method === "GET" && url.pathname === "/market-feed-health") {
      try {
        return json(await buildMarketFeedHealth(env));
      } catch (error) {
        console.error("Market feed health check failed", error);
        return json({ ok: false, error: "Market feed health check failed" }, 503);
      }
    }

    if (request.method === "GET" && url.pathname === "/market-health") {
      try {
        return json(await buildPublicMarketHealth(env));
      } catch (error) {
        console.error("Public market health check failed", error);
        return json({ ok: false, error: "Market health check failed" }, 503);
      }
    }

    if (url.pathname.startsWith("/admin/") && !isAuthorized(request, env)) {
      return json({ error: "Unauthorized" }, 401);
    }

    if (request.method === "POST" && url.pathname === "/admin/test-discord") {
      if (!env.DISCORD_WEBHOOK_URL) {
        return json({ error: "DISCORD_WEBHOOK_URL is not configured" }, 503);
      }

      try {
        await sendDiscord(
          env.DISCORD_WEBHOOK_URL,
          "✅ **Albion Market Monitor**\nDiscord通知テストに成功しました！Workerからの通知を受信できています。"
        );
        return json({ ok: true, message: "Discord test notification sent" });
      } catch (error) {
        console.error("Discord test failed", error);
        return json({ error: "Discord notification failed", detail: error.message }, 502);
      }
    }

    if (request.method === "POST" && url.pathname === "/admin/test-spread") {
      if (!env.DISCORD_WEBHOOK_URL) {
        return json({ error: "DISCORD_WEBHOOK_URL is not configured" }, 503);
      }
      try {
        const rules = await getEnabledRules(env.DB);
        if (!rules.length) return json({ error: "先に監視ルールを1件登録してください。" }, 400);
        const rule = rules[0];
        const threshold = Number(rule.min_spread || 0);
        const buyPrice = 10000;
        const spread = Math.max(1500, threshold + 500);
        const sellPrice = buyPrice + spread;
        const itemName = rule.item_name || rule.item_id;
        const message =
          `🧪 **【テスト】Albion価格差アラート**\n` +
          `アイテム：${itemName}（品質 ${rule.quality}）\n` +
          `購入：${rule.buy_city} / ${buyPrice.toLocaleString()}\n` +
          `売却：${rule.sell_city} / ${sellPrice.toLocaleString()}\n` +
          `価格差：**${spread.toLocaleString()}**（設定値：${threshold.toLocaleString()}以上）\n` +
          `※これは通知テスト用の架空価格です。実際の市場データ・監視履歴には保存していません。`;
        await sendDiscord(env.DISCORD_WEBHOOK_URL, message);
        return json({ ok: true, message: "Synthetic spread test notification sent", spread });
      } catch (error) {
        console.error("Synthetic spread test failed", error);
        return json({ error: "テスト通知を送信できませんでした。", detail: error.message }, 502);
      }
    }

    if (request.method === "GET" && url.pathname === "/admin/alert-events") {
      const requestedLimit = Number(url.searchParams.get("limit") || 100);
      const limit = Number.isInteger(requestedLimit) ? Math.min(Math.max(requestedLimit, 1), 200) : 100;
      const alertType = url.searchParams.get("type");
      const allowedTypes = new Set(["spread", "buy_price_drop", "low_sell_stock"]);
      let query = `
        SELECT e.id, e.watch_rule_id, e.alert_type, e.message,
               e.buy_price, e.sell_price, e.spread,
               e.source_observed_at, e.created_at, e.delivered_at,
               w.item_name, w.item_id, w.quality, w.buy_city, w.sell_city
        FROM alert_events e
        LEFT JOIN watch_rules w ON w.id = e.watch_rule_id
      `;
      const bindings = [];
      if (allowedTypes.has(alertType)) {
        query += " WHERE e.alert_type = ?";
        bindings.push(alertType);
      }
      query += " ORDER BY e.created_at DESC, e.id DESC LIMIT ?";
      bindings.push(limit);
      const result = await env.DB.prepare(query).bind(...bindings).all();
      return json({ events: result.results || [] });
    }

    if (request.method === "GET" && url.pathname === "/admin/watch-rules") {
      const rules = await env.DB.prepare(
        "SELECT * FROM watch_rules ORDER BY created_at DESC"
      ).all();
      return json({ rules: rules.results || [] });
    }

    if (request.method === "POST" && url.pathname === "/admin/watch-rules") {
      let body;
      try {
        body = await request.json();
      } catch {
        return json({ error: "Request body must be valid JSON" }, 400);
      }

      const { item_id, item_name, quality, buy_city, sell_city, min_spread } = body || {};
      if (!validItemId(item_id)) return json({ error: "Invalid item_id" }, 400);
      if (!validQuality(quality)) return json({ error: "quality must be 1-5" }, 400);
      if (!ALLOWED_CITIES.has(buy_city) || !ALLOWED_CITIES.has(sell_city) || buy_city === sell_city) {
        return json({ error: "Choose two different supported market cities" }, 400);
      }

      const id = crypto.randomUUID();
      const threshold = min_spread === undefined || min_spread === null ? 0 : Number(min_spread);
      if (!Number.isFinite(threshold) || threshold < 0) {
        return json({ error: "min_spread must be zero or a positive number" }, 400);
      }

      await env.DB.prepare(
        `INSERT INTO watch_rules
          (id, item_id, item_name, quality, buy_city, sell_city, min_spread, enabled)
         VALUES (?, ?, ?, ?, ?, ?, ?, 1)`
      ).bind(
        id,
        item_id,
        typeof item_name === "string" ? item_name.slice(0, 120) : null,
        Number(quality),
        buy_city,
        sell_city,
        threshold
      ).run();

      return json({ ok: true, id, message: "Watch rule created" }, 201);
    }

    if (request.method === "DELETE" && url.pathname.startsWith("/admin/watch-rules/")) {
      const id = decodeURIComponent(url.pathname.slice("/admin/watch-rules/".length));
      if (!id || id.length > 100) return json({ error: "Invalid rule id" }, 400);
      const result = await env.DB.prepare("DELETE FROM watch_rules WHERE id = ?").bind(id).run();
      return json({ ok: true, deleted: result.meta?.changes || 0 });
    }

    if (request.method === "POST" && url.pathname === "/admin/poll-now") {
      try {
        const result = await pollMarketData(env);
        return json(result, result.ok ? 200 : 502);
      } catch (error) {
        console.error("Manual market poll failed", error);
        return json({ error: "Market poll failed", detail: error.message }, 500);
      }
    }

    return json({ error: "Not found" }, 404);
  },

  async scheduled(controller, env, ctx) {
    ctx.waitUntil((async () => {
      try {
        if (controller.cron === "0 23 * * *") {
          const report = await sendDailyHealthReport(env);
          console.log("Albion daily health report completed", {
            scheduledTime: controller.scheduledTime,
            cron: controller.cron,
            ...report
          });
          return;
        }
        const result = await pollMarketData(env);
        console.log("Albion market poll completed", {
          scheduledTime: controller.scheduledTime,
          cron: controller.cron,
          ...result
        });
      } catch (error) {
        console.error("Albion scheduled task failed", {
          scheduledTime: controller.scheduledTime,
          cron: controller.cron,
          error: error.message
        });
        if (controller.cron === "0 23 * * *" && env.DISCORD_WEBHOOK_URL) {
          try {
            await sendDiscord(
              env.DISCORD_WEBHOOK_URL,
              "⚠️ **Albion Market Tool 日次ヘルスレポート失敗**\\n" +
              "日次チェック中にエラーが発生しました: " + error.message
            );
          } catch (notifyError) {
            console.error("Daily health failure notification failed", notifyError);
          }
        }
      }
    })());
  }
};

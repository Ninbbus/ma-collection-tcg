// Récupère les catalogues de cartes et écrit des fichiers JSON compacts dans _site/data.
// Lancé chaque nuit par GitHub Actions (Node 20+, fetch natif).
// Si une source est indisponible, on reprend les données déjà publiées sur le site.

import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

const OUT = process.env.OUT_DIR || "_site/data";
const PAGES_URL = (process.env.PAGES_URL || "").replace(/\/$/, "");
const UA = "ma-collection-tcg/1.0 (collection perso; github.com/Ninbbus/ma-collection-tcg)";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function getJSON(url, { tries = 4 } = {}) {
  let last;
  for (let i = 0; i < tries; i++) {
    try {
      const res = await fetch(url, {
        headers: { Accept: "application/json", "User-Agent": UA },
        signal: AbortSignal.timeout(120000),
      });
      if (res.status === 404) return null;
      if (!res.ok) throw new Error(`HTTP ${res.status} sur ${url}`);
      return await res.json();
    } catch (e) {
      last = e;
      await sleep(1500 * (i + 1));
    }
  }
  throw last;
}

async function pool(items, size, fn) {
  const out = new Array(items.length);
  let i = 0;
  const workers = Array.from({ length: Math.min(size, items.length) }, async () => {
    while (i < items.length) {
      const idx = i++;
      out[idx] = await fn(items[idx], idx);
    }
  });
  await Promise.all(workers);
  return out;
}

const slug = (s) =>
  String(s)
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[^a-zA-Z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .toLowerCase() || "set";

const norm = (s) => String(s ?? "").normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]/g, "");

async function writeJSON(path, data) {
  await mkdir(join(path, ".."), { recursive: true });
  await writeFile(path, JSON.stringify(data));
}

// Écrit un jeu complet : index des sets, un fichier par set, index de recherche.
async function writeGame(game, sets) {
  const dir = join(OUT, game);
  await mkdir(dir, { recursive: true });
  const index = [];
  const search = [];
  for (const s of sets) {
    await writeJSON(join(dir, "sets", `${s.id}.json`), { id: s.id, name: s.name, cards: s.cards });
    index.push({ id: s.id, name: s.name, code: s.code || "", date: s.date || "", group: s.group || "", count: s.cards.length, ...(s.official ? { official: s.official } : {}) });
    for (const c of s.cards) search.push([c.id, c.name, s.id, c.no || "", c.img || ""]);
  }
  // Préfixe commun des URL d'images, retiré de chaque ligne pour alléger l'index de recherche.
  const imgs = search.map((r) => r[4]).filter(Boolean);
  let base = imgs[0] || "";
  for (const u of imgs) {
    let i = 0;
    while (i < base.length && i < u.length && base[i] === u[i]) i++;
    base = base.slice(0, i);
    if (!base) break;
  }
  base = base.slice(0, base.lastIndexOf("/") + 1);
  if (base) for (const r of search) if (r[4].startsWith(base)) r[4] = r[4].slice(base.length);
  await writeJSON(join(dir, "sets.json"), index);
  await writeJSON(join(dir, "search.json"), { base, rows: search });
  return { sets: index.length, cards: search.length };
}

// Reprise des données publiées précédemment (si la source est bloquée ce soir-là).
async function copyPrevious(game) {
  if (!PAGES_URL) throw new Error("pas d'URL du site pour récupérer les anciennes données");
  const base = `${PAGES_URL}/data/${game}`;
  const index = await getJSON(`${base}/sets.json`, { tries: 2 });
  if (!Array.isArray(index)) throw new Error("aucune donnée précédente");
  const sets = await pool(index, 8, async (s) => {
    const full = await getJSON(`${base}/sets/${s.id}.json`, { tries: 2 });
    return { ...s, cards: full?.cards || [] };
  });
  return sets;
}

/* ---------------- Riftbound ---------------- */

// Identité exacte d'une impression : set + code imprimé (« 019a », « 299* », « R01 », « SP1 »).
// Les deux sources utilisent les mêmes codes : on rapproche sur ce code, jamais sur le nom seul.
function rbVariant(setId, code, total, meta = {}) {
  const raw = String(code || "").toLowerCase();
  const sig = raw.includes("*") || !!meta.signature;
  const bare = raw.replace(/\*/g, "").replace(/^0+(\d)/, "$1");
  const num = /^(\d+)/.exec(bare)?.[1];
  const aa = /^\d+[a-z]$/.test(bare) || !!meta.alternate_art;
  const ovr = (!!num && !!total && +num > +total) || !!meta.overnumbered;
  return { key: `${setId}|${bare}|${sig ? "s" : ""}`, sig, aa, ovr };
}
const flags = (v) => ({ ...(v.sig ? { sig: true } : {}), ...(v.ovr ? { ovr: true } : {}), ...(v.aa ? { aa: true } : {}) });
// « Jinx, Demolitionist (Overnumbered) » -> « Jinx, Demolitionist » : la version est affichée à part.
const rbName = (n) =>
  String(n || "?")
    .replace(/\s*\((alternate art|overnumbered|signature|signed)\)\s*$/i, "")
    .replace(/\s+-\s+/, ", ")
    .trim();

// Source 1 : Riftcodex (API communautaire).
async function riftcodexCards() {
  const API = "https://api.riftcodex.com";
  const listOf = (body) => (Array.isArray(body) ? body : body?.items || body?.data || []);

  const setsBody = await getJSON(`${API}/sets`).catch(() => null);
  const setMeta = new Map();
  for (const s of listOf(setsBody)) {
    const id = String(s.set_id || s.id || "").toLowerCase();
    if (id) setMeta.set(id, { name: s.label || s.name || id.toUpperCase(), date: s.published_on || s.release_date || s.published || "" });
  }

  const cards = [];
  let page = 1;
  for (;;) {
    const body = await getJSON(`${API}/cards?page=${page}&size=100&limit=100`);
    const items = listOf(body);
    if (!items.length) break;
    cards.push(...items);
    const pages = body?.pages || 0;
    if (pages && page >= pages) break;
    if (!pages && items.length < 100) break;
    page++;
    await sleep(250);
  }
  if (!cards.length) throw new Error("Riftcodex n'a renvoyé aucune carte");

  // Riftcodex renvoie certaines cartes plusieurs fois (constaté sur Vendetta) : une seule par identifiant.
  const unique = new Map();
  for (const c of cards) {
    const k = String(c.riftbound_id || c.id).toLowerCase();
    if (!unique.has(k)) unique.set(k, c);
  }

  return [...unique.values()].map((c) => {
    const setId = String(c.set?.set_id || "autre").toLowerCase();
    const m = setMeta.get(setId);
    const meta = c.metadata || {};
    const parts = String(c.riftbound_id || "").split("-");
    const code = parts.length >= 3 ? parts.slice(1, -1).join("-") : parts[1] || String(c.collector_number ?? "");
    const total = parts.length >= 3 && /^\d+$/.test(parts.at(-1)) ? parts.at(-1) : null;
    const v = rbVariant(setId, code, total, meta);
    return {
      setId,
      setName: m?.name || c.set?.label || setId.toUpperCase(),
      setDate: m?.date || "",
      vkey: v.key,
      id: String(c.riftbound_id || c.id),
      no: c.riftbound_id ? String(c.riftbound_id).toUpperCase() : String(c.collector_number ?? ""),
      n: c.collector_number ?? null,
      name: rbName(c.name),
      img: c.media?.image_url || "",
      rar: c.classification?.rarity || "",
      type: c.classification?.type || "",
      dom: (c.classification?.domain || []).join(" / "),
      ...flags(v),
    };
  });
}

// Source 2 : galerie officielle de Riot. La page Next.js embarque toute la liste de cartes
// dans <script id="__NEXT_DATA__">. Les nouveaux sets y apparaissent dès leur sortie.
async function riotGalleryCards() {
  const res = await fetch("https://playriftbound.com/en-us/card-gallery/", {
    headers: { "User-Agent": UA, Accept: "text/html" },
    signal: AbortSignal.timeout(120000),
  });
  if (!res.ok) throw new Error(`galerie Riot : HTTP ${res.status}`);
  const page = await res.text();
  const m = page.match(/<script id="__NEXT_DATA__" type="application\/json"[^>]*>([\s\S]*?)<\/script>/);
  if (!m) throw new Error("galerie Riot : __NEXT_DATA__ introuvable");
  const data = JSON.parse(m[1]);

  const find = (node, depth = 0) => {
    if (depth > 14 || !node || typeof node !== "object") return null;
    if (Array.isArray(node)) {
      if (node.length && node[0] && typeof node[0] === "object" && "publicCode" in node[0]) return node;
      for (const v of node) {
        const got = find(v, depth + 1);
        if (got) return got;
      }
      return null;
    }
    for (const v of Object.values(node)) {
      const got = find(v, depth + 1);
      if (got) return got;
    }
    return null;
  };
  const raw = find(data.props || data);
  if (!raw?.length) throw new Error("galerie Riot : liste de cartes introuvable");

  return raw.map((c) => {
    const pub = String(c.publicCode || "");
    const head = pub.split("/")[0];
    const total = /^\d+$/.test(pub.split("/")[1] || "") ? pub.split("/")[1] : null;
    const code = head.includes("-") ? head.split("-").slice(1).join("-") : head;
    const setCode = String(c.set?.value?.id || head.split("-")[0] || "autre");
    const setId = setCode.toLowerCase();
    const v = rbVariant(setId, code, total);
    const name = c.subtitle ? `${c.name}, ${c.subtitle}` : c.name;
    return {
      setId,
      setName: c.set?.value?.label || setCode,
      setDate: "",
      vkey: v.key,
      id: String(c.id || pub),
      no: head.replace("*", "") + (v.sig ? " ✍" : ""),
      n: c.collectorNumber ?? null,
      name: name || "?",
      img: c.cardImage?.url || "",
      rar: c.rarity?.value?.label || "",
      type: (c.cardType?.type || []).map((t) => t.label).join(" / "),
      dom: (c.domain?.values || []).map((d) => d.label).join(" / "),
      ...flags(v),
    };
  });
}

async function riftbound() {
  const [codex, riot] = await Promise.allSettled([riftcodexCards(), riotGalleryCards()]);
  if (codex.status === "rejected") console.error(`  Riftcodex indisponible : ${codex.reason?.message}`);
  if (riot.status === "rejected") console.error(`  Galerie Riot indisponible : ${riot.reason?.message}`);
  const a = codex.status === "fulfilled" ? codex.value : [];
  const b = riot.status === "fulfilled" ? riot.value : [];
  console.log(`  Riftcodex : ${a.length} cartes, galerie Riot : ${b.length} cartes`);
  if (!a.length && !b.length) throw new Error("aucune source Riftbound disponible");

  // Riftcodex reste la base (identifiants inchangés pour les collections existantes) ;
  // la galerie Riot complète ce qui manque (sets récents, signées, overnumber).
  // Rapprochement uniquement sur l'impression exacte (set + code imprimé + signée ou non).
  const byKey = new Map();
  for (const c of a) if (!byKey.has(c.vkey)) byKey.set(c.vkey, c);
  const merged = [...byKey.values()];
  let added = 0;
  let enriched = 0;
  for (const c of b) {
    const x = byKey.get(c.vkey);
    if (x) {
      if (x.n == null && c.n != null) x.n = c.n;
      if (!x.img && c.img) x.img = c.img;
      if (!x.rar && c.rar) x.rar = c.rar;
      if (!x.type && c.type) x.type = c.type;
      if (!x.dom && c.dom) x.dom = c.dom;
      for (const f of ["sig", "ovr", "aa"]) if (c[f]) x[f] = true;
      enriched++;
      continue;
    }
    byKey.set(c.vkey, c);
    merged.push(c);
    added++;
  }
  console.log(`  ${added} cartes ajoutées depuis la galerie Riot, ${enriched} rapprochées de Riftcodex`);
  const stat = (k) => merged.filter((c) => c[k]).length;
  const perSet = {};
  for (const c of merged) {
    const k = c.setId.toUpperCase();
    perSet[k] ||= { cartes: 0, sig: 0, ovr: 0, aa: 0 };
    perSet[k].cartes++;
    for (const f of ["sig", "ovr", "aa"]) if (c[f]) perSet[k][f]++;
  }
  const summary = `${added} ajoutées depuis Riot, ${enriched} rapprochées. ` + Object.entries(perSet).map(([k, v]) => `${k} ${v.cartes} (signées ${v.sig}, overnumber ${v.ovr}, alt ${v.aa})`).join(" · ");
  console.log(process.env.GITHUB_ACTIONS ? `::notice title=Riftbound::${summary}` : `  ${summary}`);

  const bySet = new Map();
  for (const c of merged) {
    if (!bySet.has(c.setId)) bySet.set(c.setId, { name: c.setName, date: c.setDate, cards: [] });
    const s = bySet.get(c.setId);
    if (!s.date && c.setDate) s.date = c.setDate;
    const { setId, setName, setDate, vkey, ...card } = c;
    s.cards.push(card);
  }

  const sets = [];
  for (const [id, s] of bySet) {
    s.cards.sort((x, y) => (x.n ?? 9999) - (y.n ?? 9999) || x.no.localeCompare(y.no, "en", { numeric: true }));
    sets.push({ id, name: s.name, code: id.toUpperCase(), date: s.date, cards: s.cards });
  }
  // Sets datés du plus récent au plus ancien ; un set sans date (souvent tout nouveau) passe en tête.
  sets.sort((x, y) => (x.date ? 1 : 0) - (y.date ? 1 : 0) || (y.date || "").localeCompare(x.date || ""));
  return sets;
}

/* ---------------- Yu-Gi-Oh (YGOPRODeck) ---------------- */

async function yugioh() {
  const API = "https://db.ygoprodeck.com/api/v7";
  const [setList, all] = await Promise.all([getJSON(`${API}/cardsets.php`), getJSON(`${API}/cardinfo.php`)]);
  const cards = all?.data || [];
  if (!cards.length) throw new Error("YGOPRODeck n'a renvoyé aucune carte");

  const meta = new Map();
  const usedIds = new Set();
  for (const s of setList || []) {
    let id = slug(s.set_code || s.set_name);
    if (usedIds.has(id)) id = `${id}-${slug(s.set_name)}`;
    usedIds.add(id);
    meta.set(s.set_name, { id, name: s.set_name, code: s.set_code || "", date: s.tcg_date || "" });
  }

  const bySet = new Map();
  for (const c of cards) {
    const img = c.card_images?.[0]?.image_url_small || "";
    for (const p of c.card_sets || []) {
      let m = meta.get(p.set_name);
      if (!m) {
        m = { id: slug(p.set_name), name: p.set_name, code: "", date: "" };
        meta.set(p.set_name, m);
      }
      if (!bySet.has(m.id)) bySet.set(m.id, { m, list: [], seen: new Set() });
      const entry = bySet.get(m.id);
      const pid = `${p.set_code}|${p.set_rarity_code || p.set_rarity}`;
      if (entry.seen.has(pid)) continue;
      entry.seen.add(pid);
      entry.list.push({
        id: pid,
        no: p.set_code,
        name: c.name,
        img,
        rar: p.set_rarity || "",
        type: c.type || "",
      });
    }
  }

  const sets = [];
  for (const { m, list } of bySet.values()) {
    list.sort((a, b) => a.no.localeCompare(b.no, "en", { numeric: true }) || a.rar.localeCompare(b.rar));
    sets.push({ id: m.id, name: m.name, code: m.code, date: m.date, cards: list });
  }
  sets.sort((a, b) => (b.date || "").localeCompare(a.date || ""));
  return sets;
}

/* ---------------- Pokémon (TCGdex) ---------------- */

async function pokemon() {
  const API = "https://api.tcgdex.net/v2/en";
  const series = (await getJSON(`${API}/series`)) || [];
  const seriesSets = await pool(series, 4, async (s) => {
    const full = await getJSON(`${API}/series/${encodeURIComponent(s.id)}`).catch(() => null);
    return (full?.sets || []).map((x) => ({ id: x.id, serie: s.name }));
  });
  const refs = seriesSets.flat();
  if (!refs.length) throw new Error("TCGdex n'a renvoyé aucun set");

  const sets = await pool(refs, 6, async (ref) => {
    const s = await getJSON(`${API}/sets/${encodeURIComponent(ref.id)}`).catch(() => null);
    if (!s) return null;
    const list = (s.cards || []).map((c) => ({
      id: c.id,
      no: String(c.localId ?? ""),
      name: c.name || "?",
      img: c.image ? `${c.image}/low.webp` : "",
    }));
    list.sort((a, b) => a.no.localeCompare(b.no, "en", { numeric: true }));
    return { id: slug(s.id), name: s.name, code: s.id, date: s.releaseDate || "", group: ref.serie, official: s.cardCount?.official || 0, cards: list };
  });
  const ok = sets.filter((s) => s && s.cards.length);
  ok.sort((a, b) => (b.date || "").localeCompare(a.date || ""));
  const all = ok.flatMap((s) => s.cards);

  // 1. Détails carte par carte (espèce = n° de Pokédex, rareté, image), mis en cache d'une nuit à l'autre :
  //    seules les cartes jamais détaillées sont demandées à TCGdex (la première nuit les fait toutes, par tranches).
  const prev = new Map();
  try {
    for (const s of await copyPrevious("pokemon")) for (const c of s.cards || []) prev.set(c.id, c);
  } catch (e) {
    console.log(`  Pas de données précédentes Pokémon (${e.message})`);
  }
  const todo = [];
  for (const c of all) {
    const p = prev.get(c.id);
    // dx = 2 : détails incluant le n° de produit Cardmarket (les fiches dx = 1 sont redemandées une fois)
    if (p?.dx >= 2) {
      c.dx = 2;
      if (p.cm) c.cm = p.cm;
      if (p.dex) c.dex = p.dex;
      if (p.rar) c.rar = p.rar;
      if (!c.img && p.img) c.img = p.img;
    } else todo.push(c);
  }
  const deadline = Date.now() + 40 * 60 * 1000; // au plus 40 min par nuit pour les détails
  let detailed = 0;
  await pool(todo, 10, async (c) => {
    if (Date.now() > deadline) return;
    const d = await getJSON(`${API}/cards/${encodeURIComponent(c.id)}`, { tries: 2 }).catch(() => null);
    if (!d) return;
    c.dx = 2;
    const cm = d.pricing?.cardmarket?.idProduct;
    if (Number.isInteger(cm) && cm > 0) c.cm = cm;
    if (Array.isArray(d.dexId) && d.dexId.length) c.dex = d.dexId;
    if (d.rarity && d.rarity !== "None") c.rar = d.rarity;
    if (!c.img && d.image) c.img = `${d.image}/low.webp`;
    detailed++;
  });

  // 2. Images manquantes : complément depuis pokemontcg.io (même set retrouvé par nom et date).
  const missingBefore = all.filter((c) => !c.img).length;
  let filled = 0;
  if (missingBefore) {
    try {
      const body = await getJSON("https://api.pokemontcg.io/v2/sets?pageSize=250&select=id,name,releaseDate,printedTotal");
      const key = (n) => norm(n).replace(/pokemon|tcg/g, "");
      const byName = new Map();
      const ptcgSets = body?.data || [];
      for (const x of ptcgSets) {
        const k = key(x.name);
        byName.set(k, [...(byName.get(k) || []), x]);
      }
      for (const s of ok) {
        const miss = s.cards.filter((c) => !c.img);
        if (!miss.length) continue;
        const cands = byName.get(key(s.name)) || [];
        const date = (s.date || "").replace(/-/g, "/");
        const match =
          cands.find((x) => x.releaseDate === date) ||
          cands.find((x) => x.printedTotal === s.official) ||
          (cands.length === 1 ? cands[0] : null) ||
          // noms différents d'une base à l'autre (« Base Set » / « Base ») : même date et même total
          ptcgSets.find((x) => x.releaseDate === date && s.official && x.printedTotal === s.official);
        if (!match) continue;
        for (const c of miss) {
          const num = /^\d+$/.test(c.no) ? String(+c.no) : c.no;
          c.img = `https://images.pokemontcg.io/${match.id}/${num}.png`;
          filled++;
        }
      }
    } catch (e) {
      console.log(`  pokemontcg.io indisponible (${e.message})`);
    }
  }

  // 3. Noms français des espèces (PokéAPI), également mis en cache.
  let species = {};
  try {
    species = (await getJSON(`${PAGES_URL}/data/pokemon/species.json`, { tries: 1 })) || {};
  } catch {}
  const dexes = [...new Set(all.flatMap((c) => c.dex || []))].filter((n) => !species[n]);
  await pool(dexes, 8, async (n) => {
    const d = await getJSON(`https://pokeapi.co/api/v2/pokemon-species/${n}`, { tries: 2 }).catch(() => null);
    const fr = d?.names?.find((x) => x.language?.name === "fr")?.name;
    if (fr) species[n] = fr;
  });
  await writeJSON(join(OUT, "pokemon", "species.json"), species);

  const withDex = all.filter((c) => c.dex).length;
  const withRar = all.filter((c) => c.rar).length;
  const pending = all.filter((c) => (c.dx || 0) < 2).length;
  const msg = `${all.length} cartes · ${detailed} détaillées cette nuit${pending ? `, ${pending} restantes pour les prochaines nuits` : ""} · espèce connue : ${withDex} · rareté : ${withRar} · images manquantes : ${missingBefore} (dont ${filled} complétées via pokemontcg.io) · ${Object.keys(species).length} noms d'espèces en français`;
  console.log(process.env.GITHUB_ACTIONS ? `::notice title=Pokémon::${msg}` : `  ${msg}`);
  return ok;
}

/* ---------------- Cardmarket : n° de produit de chaque carte ---------------- */
// Cardmarket publie son catalogue de produits (fichiers publics, mis à jour chaque jour) et redirige
// cardmarket.com/<jeu>/Products?idProduct=N vers la page de la carte. On stocke N dans « cm ».

const CM_GAME = { riftbound: 22, yugioh: 3, pokemon: 6 };
const baseName = (n) => norm(String(n || "").replace(/\s*\([^)]*\)\s*$/, ""));

async function cardmarketProducts(game) {
  const body = await getJSON(`https://downloads.s3.cardmarket.com/productCatalog/productList/products_singles_${CM_GAME[game]}.json`, { tries: 2 });
  const list = Array.isArray(body) ? body : body?.products || [];
  return list.filter((p) => p && p.idProduct);
}

// Riftbound : Cardmarket crée un produit par version (normale, alt art, overnumber, signée), tous sous le même nom,
// dans l'ordre d'impression. On reconnaît l'extension de chaque set, puis on associe les versions dans l'ordre
// (numéro, lettre, signée) aux produits du même nom triés par n° de produit. Les identifiants de rbjson, quand
// ils existent, priment.
async function attachRiftbound(sets, products) {
  const exact = new Map();
  try {
    const body = await getJSON("https://github.com/ArthurG-data/rbjson/releases/latest/download/AllPrintings.json", { tries: 2 });
    for (const pr of Object.values(body?.data || {})) {
      if (pr.language && pr.language !== "en") continue;
      const cm = pr.identifiers?.cardmarketProductIds?.[0];
      if (!cm || !pr.id) continue;
      const m = /^([A-Z0-9]+)-0*(\d+)([a-z]?)(\*?)$/i.exec(pr.id);
      if (m) exact.set(`${m[1].toLowerCase()}|${m[2]}${m[3].toLowerCase()}${m[4]}`, +cm);
    }
  } catch (e) {
    console.log(`  rbjson indisponible (${e.message})`);
  }
  const byExpName = new Map(); // idExpansion -> nom -> [produits triés]
  const expsByName = new Map();
  for (const p of products) {
    const k = baseName(p.name);
    if (!byExpName.has(p.idExpansion)) byExpName.set(p.idExpansion, new Map());
    const m = byExpName.get(p.idExpansion);
    m.set(k, [...(m.get(k) || []), p]);
    expsByName.set(k, new Set([...(expsByName.get(k) || []), p.idExpansion]));
  }
  for (const m of byExpName.values()) for (const l of m.values()) l.sort((a, b) => a.idProduct - b.idProduct);
  const parse = (c) => {
    const m = /^([a-z0-9]+)-0*(\d+)([a-z]?)(\*?)-/.exec(String(c.id).toLowerCase().replace("-star-", "*-"));
    return m ? { set: m[1], num: +m[2], letter: m[3], star: m[4] } : null;
  };
  let zipped = 0;
  for (const s of sets) {
    // extension Cardmarket de ce set : celle qui partage le plus de noms
    const names = [...new Set(s.cards.map((c) => baseName(c.name)))];
    const votes = new Map();
    for (const n of names) for (const e of expsByName.get(n) || []) votes.set(e, (votes.get(e) || 0) + 1);
    const exp = [...votes].sort((a, b) => b[1] - a[1])[0];
    const expMap = exp && exp[1] >= Math.min(3, names.length) ? byExpName.get(exp[0]) : null;
    const groups = new Map();
    for (const c of s.cards) groups.set(baseName(c.name), [...(groups.get(baseName(c.name)) || []), c]);
    for (const [name, cards] of groups) {
      cards.sort((a, b) => {
        const pa = parse(a) || { num: a.n || 0, letter: "", star: "" };
        const pb = parse(b) || { num: b.n || 0, letter: "", star: "" };
        return pa.num - pb.num || pa.letter.localeCompare(pb.letter) || pa.star.localeCompare(pb.star);
      });
      const prods = expMap?.get(name) || [];
      if (prods.length >= cards.length) {
        cards.forEach((c, i) => (c.cm = prods[i].idProduct));
        zipped += cards.length;
      } else if (prods.length) {
        cards[0].cm = prods[0].idProduct;
      }
      for (const c of cards) {
        const p = parse(c);
        const ex = p && exact.get(`${p.set}|${p.num}${p.letter}${p.star}`);
        if (ex) c.cm = ex;
      }
      // version restée sans produit : page de la carte de base, sinon même nom dans une autre extension
      const base = cards.find((c) => c.cm)?.cm;
      for (const c of cards) if (!c.cm && base) c.cm = base;
      if (!base) {
        const any = [...(expsByName.get(name) || [])].flatMap((e) => byExpName.get(e)?.get(name) || []);
        if (any.length) for (const c of cards) c.cm = Math.min(...any.map((p) => p.idProduct));
      }
      for (const c of cards) if (!c.cm) delete c.cm;
    }
  }
  console.log(`  Riftbound : ${zipped} versions associées une à une à leur produit Cardmarket`);
}

// Yu-Gi-Oh : chaque extension Cardmarket est reconnue par les noms de cartes qu'elle partage avec un set du catalogue.
function attachYugioh(sets, products) {
  const byExp = new Map();
  const expsByName = new Map();
  for (const p of products) {
    const k = baseName(p.name);
    if (!byExp.has(p.idExpansion)) byExp.set(p.idExpansion, new Map());
    const m = byExp.get(p.idExpansion);
    if (!m.has(k) || +p.idProduct < m.get(k)) m.set(k, +p.idProduct);
    expsByName.set(k, new Set([...(expsByName.get(k) || []), p.idExpansion]));
  }
  for (const s of sets) {
    const names = [...new Set(s.cards.map((c) => baseName(c.name)))];
    const votes = new Map();
    for (const n of names) for (const e of expsByName.get(n) || []) votes.set(e, (votes.get(e) || 0) + 1);
    let best = null;
    let score = 0;
    for (const [e, v] of votes) {
      const sc = v / Math.max(names.length, byExp.get(e).size); // recouvrement dans les deux sens
      if (sc > score) [best, score] = [e, sc];
    }
    if (!best || score < 0.5) continue;
    const m = byExp.get(best);
    for (const c of s.cards) {
      const cm = m.get(baseName(c.name));
      if (cm) c.cm = cm;
    }
  }
}

async function attachCardmarket(game, sets) {
  let products = [];
  try {
    products = await cardmarketProducts(game);
  } catch (e) {
    console.log(`  Catalogue Cardmarket ${game} indisponible (${e.message})`);
  }
  if (game === "riftbound") await attachRiftbound(sets, products);
  if (game === "yugioh" && products.length) attachYugioh(sets, products);
  const all = sets.flatMap((s) => s.cards);
  // Cote du jour (guide des prix public de Cardmarket) pour les produits utilisés par le catalogue.
  try {
    const guide = await getJSON(`https://downloads.s3.cardmarket.com/productCatalog/priceGuide/price_guide_${CM_GAME[game]}.json`, { tries: 2 });
    const used = new Set(all.map((c) => c.cm).filter(Boolean));
    const r = (v) => (typeof v === "number" && v > 0 ? Math.round(v * 100) / 100 : 0);
    const p = {};
    for (const g of guide?.priceGuides || []) {
      if (!used.has(g.idProduct)) continue;
      const row = [r(g.trend), r(g.avg30), r(g.low), r(g["trend-foil"])];
      if (row.some(Boolean)) p[g.idProduct] = row;
    }
    await writeJSON(join(OUT, game, "prices.json"), { updated: guide?.createdAt || new Date().toISOString(), p });
    console.log(`  Cote Cardmarket ${game} : ${Object.keys(p).length} produits`);
  } catch (e) {
    console.log(`  Guide des prix ${game} indisponible (${e.message})`);
    if (PAGES_URL) {
      const prev = await getJSON(`${PAGES_URL}/data/${game}/prices.json`, { tries: 1 }).catch(() => null);
      if (prev) await writeJSON(join(OUT, game, "prices.json"), prev);
    }
  }
  const n = all.filter((c) => c.cm).length;
  const msg = `${n} cartes sur ${all.length} avec un lien direct (${Math.round((n / Math.max(1, all.length)) * 100)} %) · catalogue Cardmarket : ${products.length} produits`;
  console.log(process.env.GITHUB_ACTIONS ? `::notice title=Cardmarket ${game}::${msg}` : `  Cardmarket ${game} : ${msg}`);
}

/* ---------------- Main ---------------- */

const games = { riftbound, yugioh, pokemon };
const summary = { updated: new Date().toISOString(), games: {} };
let failures = 0;

for (const [game, fn] of Object.entries(games)) {
  const t0 = Date.now();
  let sets;
  let source = "live";
  try {
    sets = await fn();
    await attachCardmarket(game, sets);
  } catch (e) {
    console.error(`⚠ ${game} : source indisponible (${e.message}). Reprise des données précédentes.`);
    source = "previous";
    try {
      sets = await copyPrevious(game);
    } catch (e2) {
      console.error(`✖ ${game} : pas de données précédentes (${e2.message}).`);
      sets = [];
      source = "missing";
      failures++;
    }
  }
  const stats = await writeGame(game, sets);
  if (source !== "live" && PAGES_URL) {
    const prev = await getJSON(`${PAGES_URL}/data/${game}/prices.json`, { tries: 1 }).catch(() => null);
    if (prev) await writeJSON(join(OUT, game, "prices.json"), prev);
  }
  if (game === "pokemon" && source !== "live" && PAGES_URL) {
    const sp = await getJSON(`${PAGES_URL}/data/pokemon/species.json`, { tries: 1 }).catch(() => null);
    if (sp) await writeJSON(join(OUT, "pokemon", "species.json"), sp);
  }
  summary.games[game] = { ...stats, source };
  console.log(`✔ ${game} : ${stats.sets} sets, ${stats.cards} cartes (${source}, ${((Date.now() - t0) / 1000).toFixed(1)} s)`);
}

await writeJSON(join(OUT, "meta.json"), summary);
console.log(JSON.stringify(summary, null, 2));
if (failures === Object.keys(games).length) process.exit(1);

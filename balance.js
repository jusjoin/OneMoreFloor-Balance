// Balance math for the viewer: parses a -Report dump and reproduces the game's numbers.
// Mirrors (keep in step when the C++ or Blueprints change):
//   difficulty        UOMFLevelConfigLibrary::ResolveWithWorld / RawDifficulty
//   who appears       FOMFEnemyEntry::Allows, the roster loop and PickEnemy
//   health / damage   UEnemyScalingLibrary::ScaleHealthAtDifficulty / ScaleDamageAtDifficulty (BP_BaseEnemy)
//   modifiers         URunModifierManagerSubsystem: (base + sum of Adds) x product of Multiplies
(function (root) {
  'use strict';

  // ── Parsing ────────────────────────────────────────────────────────────

  function parseDump(text) {
    const assets = {};
    let cur = null;
    for (const raw of text.split(/\r?\n/)) {
      const head = /^==== (\S+) \((.+)\)$/.exec(raw);
      if (head) {
        const path = head[1];
        const name = path.slice(path.lastIndexOf('/') + 1);
        const type = head[2];
        cur = { path, name, type, props: {} };
        if (type.startsWith('BlueprintDefaults ')) {
          cur.type = 'BlueprintDefaults';
          cur.parent = type.slice('BlueprintDefaults '.length);
        }
        assets[name] = cur;
        continue;
      }
      if (!cur) continue;
      const eq = raw.indexOf(' = ');
      if (eq < 0) continue;
      cur.props[raw.slice(0, eq)] = raw.slice(eq + 3);
    }
    return assets;
  }

  function parseCurve(value) {
    if (!value || !value.startsWith('curve')) return [];
    const keys = [];
    const re = /\(\s*([-+\d.eE]+)\s*,\s*([-+\d.eE]+)\s*\)/g;
    let m;
    while ((m = re.exec(value))) keys.push([parseFloat(m[1]), parseFloat(m[2])]);
    return keys.sort((a, b) => a[0] - b[0]);
  }

  function formatCurve(keys) {
    return keys.length ? keys.map(([x, y]) => `(${+x.toFixed(4)}, ${+y.toFixed(4)})`).join(' ') : '(empty)';
  }

  /** Asset name from an exported object or class path ("/Script/X.Y'/Game/.../Name.Name_C'" -> "Name"). */
  function refName(value) {
    if (!value || value === 'None') return null;
    const quoted = /'([^']+)'/.exec(value);
    const path = quoted ? quoted[1] : value;
    const last = path.slice(path.lastIndexOf('/') + 1);
    return last.split('.')[0];
  }

  function refNames(value) {
    const out = [];
    const re = /'([^']+)'/g;
    let m;
    while ((m = re.exec(value || ''))) out.push(refName(`'${m[1]}'`));
    return out;
  }

  function textValue(value) {
    if (!value) return '';
    const all = value.match(/"((?:[^"\\]|\\.)*)"/g);
    return all ? all[all.length - 1].slice(1, -1).replace(/\\'/g, "'") : value;
  }

  /** Array sizes are written as "[n]". */
  const count = (v) => { const m = /^\[(\d+)\]$/.exec((v || '').trim()); return m ? parseInt(m[1], 10) : 0; };
  const num = (v, d = 0) => (v === undefined || v === null || v === '' || isNaN(parseFloat(v)) ? d : parseFloat(v));

  // ── Curves (linear keys, value held flat outside the keys) ───────────────

  function evalCurve(keys, x) {
    if (!keys.length) return undefined;
    if (x <= keys[0][0]) return keys[0][1];
    const last = keys[keys.length - 1];
    if (x >= last[0]) return last[1];
    for (let i = 1; i < keys.length; i++) {
      if (x <= keys[i][0]) {
        const [x0, y0] = keys[i - 1];
        const [x1, y1] = keys[i];
        return x1 === x0 ? y1 : y0 + (y1 - y0) * ((x - x0) / (x1 - x0));
      }
    }
    return last[1];
  }

  const evalOr = (keys, x, fallback) => (keys && keys.length ? evalCurve(keys, x) : fallback);
  /** FMath::RoundToInt: halves round up. */
  const roundInt = (x) => Math.floor(x + 0.5);

  // ── Model built from a dump ─────────────────────────────────────────────

  function readEntry(props, prefix) {
    return {
      enemy: refName(props[prefix + 'EnemyClass']),
      weight: num(props[prefix + 'Weight'], 1),
      minDifficulty: num(props[prefix + 'MinDifficulty']),
      maxDifficulty: num(props[prefix + 'MaxDifficulty']),
      minFloor: num(props[prefix + 'MinFloor']),
      maxFloor: num(props[prefix + 'MaxFloor']),
      healthMultiplier: num(props[prefix + 'HealthMultiplier'], 1),
      damageMultiplier: num(props[prefix + 'DamageMultiplier'], 1),
    };
  }

  function readEntries(props, list) {
    const n = count(props[list]);
    const out = [];
    for (let i = 0; i < n; i++) out.push(readEntry(props, `${list}[${i}].`));
    return out;
  }

  function readOffsets(props, prefix) {
    return {
      all: num(props[prefix + 'All']),
      maze: num(props[prefix + 'Maze']),
      enemies: num(props[prefix + 'Enemies']),
      items: num(props[prefix + 'Items']),
    };
  }

  function buildModel(text) {
    const assets = parseDump(text);
    const of = (type) => Object.values(assets).filter((a) => a.type === type);

    const scaling = {};
    for (const a of of('EnemyScalingConfig')) {
      scaling[a.name] = {
        name: a.name,
        health: parseCurve(a.props.HealthByDifficulty),
        damage: parseCurve(a.props.DamageByDifficulty),
      };
    }

    const profiles = {};
    for (const a of of('OMFEnemySpawnProfile')) {
      profiles[a.name] = {
        name: a.name,
        roster: readEntries(a.props, 'Roster'),
        guardians: readEntries(a.props, 'GoalGuardians'),
      };
    }

    const depths = {};
    for (const a of of('OMFDepthConfig')) {
      depths[a.name] = {
        name: a.name,
        floorsBeforeBoss: Math.max(1, num(a.props.FloorsBeforeBoss, 4)),
        enemyProfile: refName(a.props['Layers.EnemyProfile']),
        bossEnemyProfile: refName(a.props['Boss.Layers.EnemyProfile']),
        bossEnemy: refName(a.props['Boss.Boss.EnemyClass']),
        offsets: readOffsets(a.props, 'DifficultyOffsets.'),
        bossOffsets: readOffsets(a.props, 'Boss.DifficultyOffsets.'),
        floorScale: num(a.props.FloorDifficultyScale, 1),
        hasFloorOverrides: (a.props.FloorOverrides || '()') !== '()',
      };
    }

    const worlds = of('OMFWorldConfig').map((a) => {
      const p = a.props;
      const pool = [];
      for (let i = 0; i < count(p['ProceduralDepths.EnemyPool']); i++) {
        const k = `ProceduralDepths.EnemyPool[${i}].`;
        pool.push({ profile: refName(p[k + 'Profile']), weight: num(p[k + 'Weight'], 1), minDepth: num(p[k + 'MinDepth']), maxDepth: num(p[k + 'MaxDepth']) });
      }
      return {
        name: a.name,
        displayName: textValue(p.DisplayName) || a.name,
        curated: refNames(p.CuratedDepths),
        procedural: {
          floorsBeforeBossByDepth: parseCurve(p['ProceduralDepths.FloorsBeforeBossByDepth']),
          defaultFloorsBeforeBoss: num(p['ProceduralDepths.DefaultFloorsBeforeBoss'], 4),
          enemyPool: pool,
          offsets: readOffsets(p, 'ProceduralDepths.DifficultyOffsets.'),
        },
        defaultEnemyProfile: refName(p['Defaults.EnemyProfile']),
        depthDifficulty: parseCurve(p.DepthDifficulty),
        floorDifficulty: parseCurve(p.FloorDifficulty),
        floorDifficultyScaleByDepth: parseCurve(p.FloorDifficultyScaleByDepth),
        enemyScaling: refName(p.EnemyScaling),
      };
    });

    const defaults = of('BlueprintDefaults');
    const byName = Object.fromEntries(defaults.map((a) => [a.name, a]));
    // Enemies: anything whose parent chain reaches the native BaseEnemy, except the abstract BP_Base* classes.
    const isEnemy = (a) => {
      for (let cur = a, guard = 0; cur && guard < 10; guard++) {
        if (cur.parent === 'BaseEnemy') return true;
        cur = byName[(cur.parent || '').replace(/_C$/, '')];
      }
      return false;
    };
    const enemies = defaults
      .filter((a) => isEnemy(a) && !a.name.startsWith('BP_Base'))
      .map((a) => ({
        name: a.name,
        displayName: (a.props.enemyName || a.name).trim(),
        health: num(a.props.maxHealth, num(a.props.health, 1)),
        damage: num(a.props['damageData.DamageAmount'], 0),
        scaling: refName(a.props.scalingConfig),
      }))
      .sort((x, y) => x.name.localeCompare(y.name));
    // Two classes with the same enemyName (e.g. a minion and its mini boss copy) get their class name added.
    const dupes = new Set(enemies.map((e) => e.displayName).filter((n, i, all) => all.indexOf(n) !== i));
    for (const e of enemies) if (dupes.has(e.displayName)) e.displayName += ` (${e.name.replace(/^BP_/, '')})`;

    const projectiles = Object.fromEntries(
      defaults.filter((a) => a.props['damageData.DamageAmount'] !== undefined && !isEnemy(a))
        .map((a) => [a.name, num(a.props['damageData.DamageAmount'])]));

    const weapons = Object.values(assets)
      .filter((a) => a.props['weaponData.projectile'] !== undefined)
      .map((a) => {
        const projectile = refName(a.props['weaponData.projectile']);
        return { name: a.name, displayName: a.props['weaponData.name'] || a.name, projectile, damage: projectiles[projectile] };
      });

    const playerAsset = byName.BP_Player;
    const player = playerAsset ? {
      maxHealth: num(playerAsset.props.maxHealth, 100),
      fireInterval: num(playerAsset.props.fireRate, 0.1),
    } : null;

    const bundles = of('ModifierBundleDataAsset').map((a) => {
      const effects = [];
      for (let i = 0; i < count(a.props.Effects); i++) {
        const k = `Effects[${i}].`;
        effects.push({
          stat: a.props[k + 'StatTarget'],
          op: a.props[k + 'Operation'],
          magnitude: num(a.props[k + 'Magnitude'], 1),
          // A bespoke effect class isn't a UStatMultiplierModifierEffect, so it doesn't count toward stat totals.
          custom: !!refName(a.props[k + 'EffectClass']),
        });
      }
      return {
        name: a.name,
        displayName: textValue(a.props.BundleName) || a.name,
        description: textValue(a.props.BundleDescription),
        valence: a.props.Valence || 'Neutral',
        maxStack: num(a.props.MaxStackCount, 0),
        // A randomizer grants one of these instead of its own effects.
        subBundles: refNames(a.props.RandomSubBundles),
        effects,
      };
    });
    for (const b of bundles) b.randomizer = b.subBundles.length > 0;

    return { scaling, profiles, depths, worlds, enemies, weapons, player, bundles, hasDefaults: defaults.length > 0 };
  }

  // ── Level resolution ────────────────────────────────────────────────────

  function depthInfo(model, world, depth) {
    const curatedName = world.curated[depth - 1];
    const d = curatedName && model.depths[curatedName];
    if (d) {
      return {
        curated: true, name: d.name, floorsBeforeBoss: d.floorsBeforeBoss, offsets: d.offsets, bossOffsets: d.bossOffsets,
        floorScale: d.floorScale, enemyProfile: d.enemyProfile, bossEnemyProfile: d.bossEnemyProfile, bossEnemy: d.bossEnemy,
        hasFloorOverrides: d.hasFloorOverrides,
      };
    }
    const r = world.procedural;
    // The game picks from the pool with the depth seed; the viewer takes the first profile the depth allows.
    const pick = r.enemyPool.find((e) => e.weight > 0 && (e.minDepth <= 0 || depth >= e.minDepth) && (e.maxDepth <= 0 || depth <= e.maxDepth));
    return {
      curated: false, name: 'procedural', floorsBeforeBoss: Math.max(1, roundInt(evalOr(r.floorsBeforeBossByDepth, depth, r.defaultFloorsBeforeBoss))),
      offsets: r.offsets, bossOffsets: { all: 0, maze: 0, enemies: 0, items: 0 }, floorScale: 1,
      enemyProfile: pick ? pick.profile : null, bossEnemyProfile: null, bossEnemy: null, hasFloorOverrides: false,
    };
  }

  /** Difficulty and enemy profile for a depth and floor of the depth (1-based). difficultyOverride replaces the raw value. */
  function resolveLevel(model, world, depth, floor, difficultyOverride) {
    const info = depthInfo(model, world, depth);
    const floorsInDepth = info.floorsBeforeBoss + 1;
    const isBossFloor = floor === floorsInDepth;
    const off = { ...info.offsets };
    if (isBossFloor) for (const k of Object.keys(off)) off[k] += info.bossOffsets[k];

    const depthD = evalOr(world.depthDifficulty, depth, (depth - 1) * 10);
    const floorD = evalOr(world.floorDifficulty, floor, floor - 1);
    const scale = evalOr(world.floorDifficultyScaleByDepth, depth, 1) * info.floorScale;
    const raw = difficultyOverride !== undefined && difficultyOverride !== null ? difficultyOverride : depthD + floorD * scale;
    const base = raw + off.all;

    const profileName = (isBossFloor && info.bossEnemyProfile) || info.enemyProfile || world.defaultEnemyProfile;
    return {
      depth, floor, floorsInDepth, isBossFloor, curated: info.curated, depthAsset: info.name, hasFloorOverrides: info.hasFloorOverrides,
      raw, difficulty: { base, maze: base + off.maze, enemies: base + off.enemies, items: base + off.items },
      profile: model.profiles[profileName] || null, profileName, bossEnemy: isBossFloor ? info.bossEnemy : null,
    };
  }

  const allowsDifficulty = (e, d) => d >= e.minDifficulty && (e.maxDifficulty <= e.minDifficulty || d <= e.maxDifficulty);
  const allowsFloor = (e, f) => (e.minFloor <= 0 || f >= e.minFloor) && (e.maxFloor <= 0 || f <= e.maxFloor);

  /** How an enemy class can show up on a level: as a minion, a goal guardian (with its pick chance) and/or the boss. */
  function appearances(level, enemyName) {
    const out = { minion: false, guardianChance: 0, boss: level.bossEnemy === enemyName };
    const p = level.profile;
    if (!p) return out;
    const d = level.difficulty.enemies;
    const ok = (e) => e.enemy && e.weight > 0 && allowsDifficulty(e, d) && allowsFloor(e, level.floor);
    out.minion = p.roster.some((e) => ok(e) && e.enemy === enemyName);
    const guardians = p.guardians.filter(ok);
    const total = guardians.reduce((s, e) => s + e.weight, 0);
    if (total > 0) out.guardianChance = guardians.filter((e) => e.enemy === enemyName).reduce((s, e) => s + e.weight, 0) / total;
    return out;
  }

  // ── Modifiers ───────────────────────────────────────────────────────────

  const STATS = {
    PlayerDamageDealt: { label: 'Player damage dealt', wired: true },
    PlayerDamageTaken: { label: 'Player damage taken', wired: true },
    PlayerMaxHealth: { label: 'Player max health', wired: true },
    PlayerFireRate: { label: 'Player fire rate (shots/s)', wired: true },
    EnemyDamageDealt: { label: 'Enemy damage dealt', wired: true },
    // Only the UI reads this one today: no enemy Blueprint resolves its health through it.
    EnemyMaxHealth: { label: 'Enemy max health', wired: false },
  };

  /** Sum of Adds and product of Multiplies per stat, from [{effects, stacks}] (custom effect classes don't count). */
  function statTotals(picks) {
    const totals = {};
    for (const stat of Object.keys(STATS)) totals[stat] = { add: 0, mult: 1 };
    for (const { effects, stacks } of picks) {
      for (let s = 0; s < stacks; s++) {
        for (const e of effects) {
          if (e.custom || !totals[e.stat]) continue;
          if (e.op === 'Add') totals[e.stat].add += e.magnitude;
          else totals[e.stat].mult *= e.magnitude;
        }
      }
    }
    return totals;
  }

  const applyStat = (base, t) => (base + t.add) * t.mult;

  // ── One enemy on one level ──────────────────────────────────────────────

  /**
   * opts: { totals, playerShot, fireInterval, playerMaxHealth, includeUnwired, overrides: {health, damage, scaling: {name: {health, damage}}} }
   */
  function enemyNumbers(model, world, level, enemy, opts) {
    const o = opts.overrides || {};
    const baseHealth = o.health !== undefined ? o.health : enemy.health;
    const baseDamage = o.damage !== undefined ? o.damage : enemy.damage;
    const scalingName = enemy.scaling || world.enemyScaling;
    const cfg = (opts.scalingOverrides && opts.scalingOverrides[scalingName]) || model.scaling[scalingName] || { health: [], damage: [] };
    const d = level.difficulty.enemies;
    const healthMult = evalOr(cfg.health, d, 1);
    const damageMult = evalOr(cfg.damage, d, 1);

    const scaledHealth = Math.max(1, roundInt(baseHealth * healthMult));
    const health = opts.includeUnwired ? Math.max(1, roundInt(applyStat(scaledHealth, opts.totals.EnemyMaxHealth))) : scaledHealth;
    const scaledDamage = roundInt(baseDamage * damageMult);
    // BP_BaseEnemy.ResolveAgentDamageDealt, then BP_Player.ApplyDamage's ResolveTakenDamage (both rounded, never below 0).
    const dealt = roundInt(Math.max(0, applyStat(scaledDamage, opts.totals.EnemyDamageDealt)));
    const taken = roundInt(Math.max(0, applyStat(dealt, opts.totals.PlayerDamageTaken)));

    const shot = opts.playerShot;
    const shotsToKill = shot > 0 ? Math.ceil(health / shot) : Infinity;
    const secondsToKill = shotsToKill === Infinity ? Infinity : Math.max(0, shotsToKill - 1) * opts.fireInterval;
    const hitsToDown = taken > 0 ? Math.ceil(opts.playerMaxHealth / taken) : Infinity;

    return {
      scalingName, healthMult, damageMult, baseHealth, baseDamage, scaledHealth, health, scaledDamage, dealt, taken,
      shotsToKill, secondsToKill, hitsToDown,
    };
  }

  /** Player side after modifiers: shot damage, fire interval and max health. */
  function playerNumbers(weaponDamage, baseFireInterval, baseMaxHealth, totals) {
    const shot = roundInt(Math.max(0, applyStat(weaponDamage, totals.PlayerDamageDealt)));
    const rate = baseFireInterval > 0 ? applyStat(1 / baseFireInterval, totals.PlayerFireRate) : 0;
    const fireInterval = rate > 0 ? 1 / rate : Infinity;
    const maxHealth = Math.max(1, roundInt(applyStat(baseMaxHealth, totals.PlayerMaxHealth)));
    return { shot, fireInterval, maxHealth };
  }

  const api = {
    parseDump, parseCurve, formatCurve, refName, textValue, evalCurve, evalOr, roundInt, buildModel, resolveLevel,
    appearances, statTotals, applyStat, enemyNumbers, playerNumbers, STATS,
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.OMFBalance = api;
})(typeof window !== 'undefined' ? window : globalThis);

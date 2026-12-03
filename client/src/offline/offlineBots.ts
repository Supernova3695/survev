// Simple server-side bot AI for offline mode.
// Bots are real players in the server Game (with a no-op socket); every tick we
// build an InputMsg for them and feed it through player.handleInput, the same path
// a human's inputs take, so they obey all the normal game rules.

import type { Client } from "../../../server/src/game/client.ts";
import type { Game } from "../../../server/src/game/game.ts";
import type { Loot } from "../../../server/src/game/objects/loot.ts";
import type { Player } from "../../../server/src/game/objects/player.ts";
import { NoOpSocket } from "../../../server/src/game/socket.ts";
import { MeleeDefs } from "../../../shared/defs/gameObjects/meleeDefs.ts";
import { OutfitDefs } from "../../../shared/defs/gameObjects/outfitDefs.ts";
import { UnlockDefs } from "../../../shared/defs/gameObjects/unlockDefs.ts";
import { GameConfig } from "../../../shared/gameConfig.ts";
import * as net from "../../../shared/net/net.ts";
import { util } from "../../../shared/utils/util.ts";
import { v2, type Vec2 } from "../../../shared/utils/v2.ts";

const BOT_NAMES = [
    "Ace",
    "Blaze",
    "Bolt",
    "Cobra",
    "Comet",
    "Dash",
    "Echo",
    "Falcon",
    "Frost",
    "Ghost",
    "Hawk",
    "Jinx",
    "Kilo",
    "Lynx",
    "Mako",
    "Nova",
    "Onyx",
    "Pike",
    "Quill",
    "Raven",
    "Rex",
    "Rogue",
    "Sable",
    "Scout",
    "Shade",
    "Slate",
    "Spike",
    "Storm",
    "Talon",
    "Viper",
    "Volt",
    "Wolf",
    "Wren",
    "Zed",
    "Zephyr",
    "Jade",
    "Ember",
    "Flint",
    "Gale",
    "Ivy",
];

const outfits = Object.keys(OutfitDefs).filter((o) => UnlockDefs.unlock_default.unlocks.includes(o));
const melees = Object.keys(MeleeDefs).filter((m) => UnlockDefs.unlock_default.unlocks.includes(m));

const GUN_SLOTS = [GameConfig.WeaponSlot.Primary, GameConfig.WeaponSlot.Secondary];

/** How far bots notice enemies. */
const SIGHT_RANGE = 45;
/** How far bots open fire with guns. */
const GUN_RANGE = 32;
/** How far bots look for loot. */
const LOOT_RANGE = 30;

class OfflineBot {
    player: Player;

    target?: Player;
    lootTarget?: Loot;
    ignoredLoot = new Set<Loot>();
    lootTimer = 0;

    wanderDir = v2.randomUnit();
    wanderTimer = 0;

    strafeSign = Math.random() < 0.5 ? 1 : -1;
    strafeTimer = 0;

    thinkTimer = Math.random() * 0.3;
    reactionTimer = 0;
    aimError = v2.create(0, 0);

    lastPos: Vec2;
    stuckTimer = 0;

    healCooldown = 0;

    /** inputs queued for the next InputMsg */
    inputs: number[] = [];
    moveDir = v2.create(0, 0);
    aimDir = v2.create(1, 0);
    shoot = false;
    shootStart = false;

    constructor(player: Player) {
        this.player = player;
        this.lastPos = v2.copy(player.pos);
    }

    update(dt: number, game: Game) {
        const p = this.player;
        if (p.dead || p.disconnected) return;

        this.thinkTimer -= dt;
        if (this.thinkTimer <= 0) {
            this.thinkTimer = 0.25;
            this.think(game);
        }

        this.act(dt, game);
        this.sendInputs();
    }

    think(game: Game) {
        const p = this.player;

        // stuck detection: if we've barely moved while trying to, pick a new direction
        if (v2.length(this.moveDir) > 0 && v2.distance(p.pos, this.lastPos) < 0.5) {
            this.stuckTimer += 0.25;
            if (this.stuckTimer > 1) {
                this.stuckTimer = 0;
                this.wanderDir = v2.randomUnit();
                this.wanderTimer = 2;
                if (this.lootTarget) this.ignoredLoot.add(this.lootTarget);
                this.lootTarget = undefined;
            }
        } else {
            this.stuckTimer = 0;
        }
        this.lastPos = v2.copy(p.pos);

        // closest visible enemy
        let best: Player | undefined;
        let bestDist = SIGHT_RANGE;
        for (const other of game.playerBarn.livingPlayers) {
            if (other === p || other.dead) continue;
            if (other.teamId === p.teamId && game.isTeamMode) continue;
            if (other.layer !== p.layer && !(other.layer & 2) && !(p.layer & 2)) continue;
            const d = v2.distance(p.pos, other.pos);
            if (d < bestDist) {
                bestDist = d;
                best = other;
            }
        }
        if (best !== this.target) {
            // small reaction delay when acquiring a new target so bots aren't instant aimbots
            this.reactionTimer = util.random(0.2, 0.5);
        }
        this.target = best;

        // closest useful loot
        if (!this.lootTarget || this.lootTarget.destroyed) {
            this.lootTarget = undefined;
            let bestLoot: Loot | undefined;
            let bestLootDist = LOOT_RANGE;
            for (const loot of game.lootBarn.loots) {
                if (loot.destroyed || loot.layer !== p.layer || this.ignoredLoot.has(loot)) continue;
                const d = v2.distance(p.pos, loot.pos);
                if (d < bestLootDist) {
                    bestLootDist = d;
                    bestLoot = loot;
                }
            }
            this.lootTarget = bestLoot;
            this.lootTimer = 0;
        }

        // pick the best weapon for the situation
        const gunSlot = GUN_SLOTS.find((s) => p.weapons[s].type && p.weapons[s].ammo > 0)
            ?? GUN_SLOTS.find((s) => p.weapons[s].type);
        if (this.target && gunSlot !== undefined) {
            if (p.curWeapIdx !== gunSlot) {
                this.inputs.push(
                    gunSlot === GameConfig.WeaponSlot.Primary
                        ? GameConfig.Input.EquipPrimary
                        : GameConfig.Input.EquipSecondary,
                );
            } else if (p.weapons[gunSlot].ammo <= 0) {
                this.inputs.push(GameConfig.Input.Reload);
            }
        } else if (this.target && p.curWeapIdx !== GameConfig.WeaponSlot.Melee) {
            this.inputs.push(GameConfig.Input.EquipMelee);
        } else if (!this.target && gunSlot !== undefined && p.weapons[gunSlot].ammo <= 0) {
            this.inputs.push(GameConfig.Input.Reload);
        }

        // heal when it's safe-ish
        if (this.healCooldown <= 0 && !this.target && !p.downed) {
            if (p.health < 40 && p.invManager.has("healthkit")) {
                this.inputs.push(GameConfig.Input.UseHealthKit);
                this.healCooldown = 8;
            } else if (p.health < 75 && p.invManager.has("bandage")) {
                this.inputs.push(GameConfig.Input.UseBandage);
                this.healCooldown = 4;
            }
        }

        this.aimError = v2.mul(v2.randomUnit(), util.random(0, 1.6));
    }

    act(dt: number, game: Game) {
        const p = this.player;
        this.healCooldown -= dt;
        this.reactionTimer -= dt;
        this.shoot = false;
        this.shootStart = false;

        const gas = game.gas;
        const outsideZone = gas.isOutSideSafeZone(p.pos) || gas.isInGas(p.pos);
        const toZone = v2.normalizeSafe(v2.sub(gas.posNew, p.pos), v2.create(1, 0));

        let move = v2.create(0, 0);

        if (this.target && !this.target.dead) {
            const toTarget = v2.sub(this.target.pos, p.pos);
            const dist = v2.length(toTarget);
            const dir = v2.normalizeSafe(toTarget, v2.create(1, 0));

            const aimPoint = v2.add(this.target.pos, this.aimError);
            this.aimDir = v2.normalizeSafe(v2.sub(aimPoint, p.pos), dir);

            const usingGun = GameConfig.WeaponType[p.curWeapIdx] === "gun";
            if (usingGun) {
                // keep a fighting distance and strafe
                this.strafeTimer -= dt;
                if (this.strafeTimer <= 0) {
                    this.strafeTimer = util.random(0.6, 1.6);
                    this.strafeSign = -this.strafeSign;
                }
                const strafe = v2.mul(v2.perp(dir), this.strafeSign);
                const approach = dist > 18 ? 1 : dist < 9 ? -1 : 0;
                move = v2.add(strafe, v2.mul(dir, approach));
                if (dist < GUN_RANGE && this.reactionTimer <= 0) {
                    this.shoot = true;
                    this.shootStart = true;
                }
            } else {
                move = dir;
                if (dist < 4 && this.reactionTimer <= 0) {
                    this.shoot = true;
                    this.shootStart = true;
                }
            }
        } else if (outsideZone) {
            move = toZone;
            this.aimDir = toZone;
        } else if (this.lootTarget && !this.lootTarget.destroyed) {
            const toLoot = v2.sub(this.lootTarget.pos, p.pos);
            const dist = v2.length(toLoot);
            move = v2.normalizeSafe(toLoot, v2.create(1, 0));
            this.aimDir = move;
            this.lootTimer += dt;
            if (dist < 2) {
                this.inputs.push(GameConfig.Input.Interact);
                // if it's still there shortly after, we probably can't pick it up
                if (this.lootTimer > 4) {
                    this.ignoredLoot.add(this.lootTarget);
                    this.lootTarget = undefined;
                }
            } else if (this.lootTimer > 10) {
                this.ignoredLoot.add(this.lootTarget);
                this.lootTarget = undefined;
            }
        } else {
            this.wanderTimer -= dt;
            if (this.wanderTimer <= 0) {
                this.wanderTimer = util.random(2, 5);
                // drift towards the safe zone while wandering
                this.wanderDir = v2.normalizeSafe(
                    v2.add(v2.randomUnit(), v2.mul(toZone, 0.6)),
                    v2.create(1, 0),
                );
            }
            move = this.wanderDir;
            this.aimDir = move;
            // punch obstacles in the way now and then (crates, barrels...)
            if (this.stuckTimer > 0.5) {
                this.shoot = true;
                this.shootStart = true;
            }
        }

        this.moveDir = move;
    }

    stream = new net.MsgStream(new ArrayBuffer(256));

    sendInputs() {
        const p = this.player;
        const msg = new net.InputMsg();

        const m = this.moveDir;
        const threshold = 0.38; // ~22.5 degrees, gives 8 directions
        msg.moveRight = m.x > threshold;
        msg.moveLeft = m.x < -threshold;
        msg.moveUp = m.y > threshold;
        msg.moveDown = m.y < -threshold;

        msg.toMouseDir = v2.copy(this.aimDir);
        msg.toMouseLen = 20;
        msg.shootHold = this.shoot;
        msg.shootStart = this.shootStart;

        for (const input of this.inputs) {
            msg.addInput(input);
        }
        this.inputs.length = 0;

        p.handleInput(msg);
    }
}

export class OfflineBotManager {
    bots: OfflineBot[] = [];

    constructor(readonly game: Game) {}

    addBots(count: number) {
        const names = [...BOT_NAMES];
        util.shuffleArray(names);
        for (let i = 0; i < count; i++) {
            if (!this.game.canJoin) break;
            this.addBot(names[i % names.length]);
        }
    }

    addBot(name: string) {
        const joinMsg = new net.JoinMsg();
        joinMsg.protocol = GameConfig.protocolVersion;
        joinMsg.name = name;
        joinMsg.bot = true;
        joinMsg.isMobile = false;
        joinMsg.loadout = {
            outfit: util.randomItem(outfits),
            melee: util.randomItem(melees),
            heal: "heal_basic",
            boost: "boost_basic",
            emotes: [],
        };

        const client = this.game.clientBarn.addClientWithPlayer(
            new NoOpSocket<Client>(),
            {
                userId: null,
                findGameIp: "",
                groupData: { autoFill: true, playerCount: 1, groupHashToJoin: "" },
            },
            joinMsg,
        );
        if (!client?.player) return;

        // nobody is listening on the other end, so skip serializing network updates for bots
        client.sendMsgs = () => {
            client.msgsToSend.length = 0;
        };

        this.bots.push(new OfflineBot(client.player));
    }

    update(dt: number) {
        for (const bot of this.bots) {
            bot.update(dt, this.game);
        }
    }
}

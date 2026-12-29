import { v } from "convex/values";
import { internalMutation, internalQuery, query } from "./_generated/server";
import { packPlayerGames, type GameLog } from "./hitRateBuilder";

/** Latest hit-rate board, or null before the first sync. */
export const latest = query({
  args: {},
  handler: async (ctx) => {
    return await ctx.db
      .query("hitRateBoards")
      .withIndex("by_key", (q) => q.eq("key", "current"))
      .unique();
  },
});

/** Cheap read of the stored board's fingerprint, for change detection. */
export const current = internalQuery({
  args: {},
  handler: async (ctx) => {
    const doc = await ctx.db
      .query("hitRateBoards")
      .withIndex("by_key", (q) => q.eq("key", "current"))
      .unique();
    return doc ? { signature: doc.signature ?? null, generatedAt: doc.generatedAt } : null;
  },
});

/**
 * Every game this season plus every game against tonight's opponent, for the
 * profile chart. Read per player so the shared board payload stays small.
 */
export const playerHistory = query({
  args: {
    playerId: v.string(),
    opponentId: v.string(),
    currentSeason: v.number(),
  },
  handler: async (ctx, args) => {
    const doc = await ctx.db
      .query("playerGameLogs")
      .withIndex("by_player", (q) => q.eq("playerId", args.playerId))
      .unique();
    if (!doc) return null;
    return packPlayerGames(doc.logs as GameLog[], {
      opponentId: args.opponentId,
      currentSeason: args.currentSeason,
    });
  },
});

/** Cached game log for one player, or null when never fetched. */
export const getLogs = internalQuery({
  args: { playerId: v.string() },
  handler: async (ctx, args) => {
    const doc = await ctx.db
      .query("playerGameLogs")
      .withIndex("by_player", (q) => q.eq("playerId", args.playerId))
      .unique();
    return doc ? { updatedAt: doc.updatedAt, logs: doc.logs } : null;
  },
});

export const saveLogs = internalMutation({
  args: { playerId: v.string(), logs: v.any() },
  handler: async (ctx, args) => {
    const existing = await ctx.db
      .query("playerGameLogs")
      .withIndex("by_player", (q) => q.eq("playerId", args.playerId))
      .unique();
    if (existing) {
      await ctx.db.patch(existing._id, { logs: args.logs, updatedAt: Date.now() });
      return existing._id;
    }
    return await ctx.db.insert("playerGameLogs", {
      playerId: args.playerId,
      logs: args.logs,
      updatedAt: Date.now(),
    });
  },
});

export const save = internalMutation({
  args: {
    key: v.string(),
    generatedAt: v.number(),
    signature: v.string(),
    payload: v.any(),
  },
  handler: async (ctx, args) => {
    const existing = await ctx.db
      .query("hitRateBoards")
      .withIndex("by_key", (q) => q.eq("key", args.key))
      .unique();
    if (existing) {
      await ctx.db.patch(existing._id, args);
      return existing._id;
    }
    return await ctx.db.insert("hitRateBoards", args);
  },
});

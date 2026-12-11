/** Saved searches. */
import {
  briefSearchShape,
  buildPredicate,
  FILTERS_AS_LOG_SHOW,
  loadSaved,
  mergeFilters,
  SAVED_PATH,
  savedSearch,
  savedSearchName,
  searchSchema,
  updateSaved,
} from "../core/filters.js";
import { fail, ok } from "../core/respond.js";
import { server } from "../server.js";
import { z } from "zod";

// ---------- saved searches ----------

server.registerTool(
  "save_search",
  {
    title: "Save a log search",
    description:
      "Save a set of filters under a name (like Console's saved searches), then pass `saved_search` to log_show, log_stream or log_stream_start. " +
      `Saved in ${SAVED_PATH}. Saving with an existing name replaces it. ` +
      "With `saved_search`, stores that search's filters combined with the ones given (copied now; later changes to it don't carry over). " +
      FILTERS_AS_LOG_SHOW,
    inputSchema: {
      name: z
        .string()
        .min(1, "name can't be empty")
        .max(100)
        .refine((n) => n !== "__proto__", { message: "That name is reserved; pick another" }),
      ...briefSearchShape,
      saved_search: savedSearchName.optional(),
    },
  },
  async (a) => {
    try {
      const { name, saved_search, ...filters } = a;
      const direct = searchSchema.parse(filters);
      const { replaced, predicate } = await updateSaved((all) => {
        // The parent is read in the same step as the write, so it can't change in between.
        const parsed = saved_search ? mergeFilters(savedSearch(all, saved_search), direct) : direct;
        const predicate = buildPredicate(parsed);
        if (!predicate) throw new Error("Give at least one filter to save");
        const had = Object.hasOwn(all, name);
        all[name] = parsed;
        return { replaced: had, predicate };
      });
      return ok({ saved: name, replaced, predicate });
    } catch (e) {
      return fail(e);
    }
  },
);

server.registerTool(
  "list_saved_searches",
  { title: "List saved searches", description: "List searches saved with save_search and the predicate each one runs.", inputSchema: {} },
  async () => {
    try {
      const all = await loadSaved();
      return ok({
        file: SAVED_PATH,
        searches: Object.entries(all).map(([name, f]) => ({ name, filters: f, predicate: buildPredicate(f) ?? null })),
      });
    } catch (e) {
      return fail(e);
    }
  },
);

server.registerTool(
  "delete_saved_search",
  { title: "Delete a saved search", description: "Remove a saved search by name.", inputSchema: { name: z.string().min(1, "name can't be empty") } },
  async (a) => {
    try {
      await updateSaved((all) => {
        if (!Object.hasOwn(all, a.name)) throw new Error(`No saved search "${a.name}"`);
        delete all[a.name];
      });
      return ok({ deleted: a.name });
    } catch (e) {
      return fail(e);
    }
  },
);

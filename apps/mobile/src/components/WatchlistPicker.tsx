/**
 * Watchlist Picker - file one instrument into a list the trader chooses
 *
 * This is not the manager sheet. `WatchlistManager` answers "which list am I looking at" and renames them;
 * this one answers "which list holds this stock" and writes to it. Keeping them apart is what stops one
 * tap from meaning two things.
 *
 * Everything the sheet prints is a fact the server already stated. Names, counts, the per-list ceiling and
 * the five-list maximum all arrive on the single `GET /v1/watchlist?list=N` page, so opening this sheet
 * costs one read that the Watchlist tab shares from cache. A list is offered a removal only where this
 * screen actually knows the symbol sits in it - the list the page on screen names, or one it wrote to a
 * moment ago - because prod's add is `ON CONFLICT DO NOTHING` (`services/watchlist.py:1344`) and nothing
 * here may claim to know the contents of a list it has never been shown.
 */

import React, { useState } from "react";
import { ActivityIndicator, Modal, ScrollView, StyleSheet, Text, TouchableOpacity, View } from "react-native";
import { Ionicons } from "@expo/vector-icons";
import {
  createdListCount,
  holdsInList,
  watchlistLabel,
  watchlistSlots,
  type WatchlistPage,
  type WatchlistTarget,
} from "@nraialgo/shared/api";
import { useApi } from "@/hooks/useApi";
import { useTheme } from "./ThemeProvider";

interface WatchlistPickerProps {
  visible: boolean;
  onClose: () => void;
  target: WatchlistTarget;
  /** The page for the one list this screen has read - it names every slot and states this one's members. */
  page: WatchlistPage | undefined;
  loading: boolean;
  /** Why the read itself failed, in the server's words, so a cold cache is never read as an empty account. */
  failure: string | null;
  warmList: number;
  onWarm: (list: number) => void;
  /** Reports the list the symbol landed in or left, so the card's star can follow it. */
  onSaved: (list: number, added: boolean) => void;
}

export function WatchlistPicker({
  visible, onClose, target, page, loading, failure, warmList, onWarm, onSaved,
}: WatchlistPickerProps) {
  const { useAddToWatchlist, useRemoveFromWatchlist, useCreateWatchlist } = useApi();
  const { resolvedTheme } = useTheme();
  const add = useAddToWatchlist();
  const drop = useRemoveFromWatchlist();
  const create = useCreateWatchlist();
  // Which lists this sheet has written to, so a second press on the same row undoes the first without
  // needing a read of a list this screen has never seen.
  const [mine, setMine] = useState<Set<number>>(() => new Set());
  const [busy, setBusy] = useState<number | "new" | null>(null);
  const [rejected, setRejected] = useState<{ list: number | "new" | null; message: string } | null>(null);

  const colors = resolvedTheme === "dark"
    ? { bg: "#0f172a", card: "#1e293b", text: "#f1f5f9", muted: "#94a3b8", border: "#334155", brand: "#38bdf8", danger: "#ef4444" }
    : { bg: "#f8fafc", card: "#ffffff", text: "#0f172a", muted: "#64748b", border: "#e2e8f0", brand: "#0284c7", danger: "#ef4444" };

  const styles = StyleSheet.create({
    overlay: { flex: 1, backgroundColor: "rgba(0,0,0,0.5)", justifyContent: "flex-end" },
    sheet: { backgroundColor: colors.bg, borderTopLeftRadius: 20, borderTopRightRadius: 20, paddingBottom: 24, maxHeight: "80%" },
    handle: { width: 40, height: 4, backgroundColor: colors.muted, borderRadius: 2, alignSelf: "center", marginTop: 12, marginBottom: 8 },
    header: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", paddingHorizontal: 16, paddingVertical: 12, borderBottomWidth: 1, borderBottomColor: colors.border },
    title: { fontSize: 18, fontWeight: "700", color: colors.text },
    subtitle: { fontSize: 12, color: colors.muted, paddingHorizontal: 16, paddingTop: 10 },
    row: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", paddingVertical: 12, borderBottomWidth: 1, borderBottomColor: colors.border },
    name: { fontSize: 15, fontWeight: "500", color: colors.text },
    count: { fontSize: 12, color: colors.muted, marginTop: 2 },
    button: { paddingHorizontal: 12, paddingVertical: 7, borderRadius: 8, borderWidth: 1, borderColor: colors.brand },
    buttonText: { fontSize: 12, fontWeight: "700", color: colors.brand },
    buttonOn: { backgroundColor: colors.brand },
    buttonOnText: { color: colors.bg },
    buttonOut: { borderColor: colors.danger },
    buttonOutText: { color: colors.danger },
    create: { marginTop: 12, paddingVertical: 11, borderRadius: 8, borderWidth: 1, borderStyle: "dashed", borderColor: colors.border },
    createInner: { flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 6 },
    createText: { fontSize: 13, fontWeight: "600", color: colors.brand, textAlign: "center" },
    content: { paddingHorizontal: 16 },
    note: { fontSize: 12, color: colors.muted, paddingTop: 12, lineHeight: 18 },
    error: { fontSize: 13, color: colors.danger, paddingTop: 6 },
    center: { paddingVertical: 28, alignItems: "center", gap: 10 },
    centerText: { fontSize: 13, color: colors.muted },
  });

  if (!visible) return null;

  const slots = watchlistSlots(page?.lists, page?.maxLists ?? 0);
  // A list may be un-removed from only where its membership is a fact this screen holds: a write it made a
  // moment ago, or the list a page actually names. `useWatchlist` runs with `placeholderData:
  // keepPreviousData`, so the page on screen can still be the previous list's while the new one loads - the
  // page's own `list` is the authority, never the number this screen asked for.
  const known = (number: number): boolean =>
    mine.has(number) || (page?.list === number && holdsInList(page, target));

  const report = (list: number | "new") => (error: { message: string }) => {
    setBusy(null);
    setRejected({ list, message: error.message });
  };

  const send = (list: number) => {
    setBusy(list);
    setRejected(null);
    add.mutate(
      { exchange: target.exchange, symbol: target.symbol, list },
      {
        onSuccess: (saved) => {
          setBusy(null);
          setRejected(null);
          setMine(prev => new Set(prev).add(saved.list));
          // The response is that list, priced: it is now the one this screen can see into.
          onWarm(saved.list);
          onSaved(saved.list, true);
        },
        onError: report(list),
      },
    );
  };

  const takeOut = (list: number) => {
    setBusy(list);
    setRejected(null);
    drop.mutate(
      { exchange: target.exchange, symbol: target.symbol, list },
      {
        onSuccess: (left) => {
          setBusy(null);
          setRejected(null);
          setMine(prev => {
            const next = new Set(prev);
            next.delete(left.list);
            return next;
          });
          onWarm(left.list);
          onSaved(left.list, false);
        },
        onError: report(list),
      },
    );
  };

  // Prod creates the lowest free slot and 409s once all five exist, so the row only appears while one is
  // open, and the new list's own page comes back with the write.
  const createAndAdd = () => {
    setBusy("new");
    setRejected(null);
    create.mutate(undefined, {
      onSuccess: (fresh) => {
        onWarm(fresh.list);
        send(fresh.list);
      },
      onError: report("new"),
    });
  };

  const roomForList = page ? createdListCount(page.lists) < page.maxLists : true;
  const retry = () => { setRejected(null); onWarm(warmList); };

  return (
    <Modal transparent animationType="slide" visible={visible} onRequestClose={onClose}>
      <TouchableOpacity style={styles.overlay} activeOpacity={1} onPress={onClose}>
        <View style={styles.sheet}>
          <View style={styles.handle} />
          <View style={styles.header}>
            <Text style={styles.title}>Add to a watchlist</Text>
            <TouchableOpacity onPress={onClose} accessibilityRole="button" accessibilityLabel="Close">
              <Ionicons name="close-outline" size={24} color={colors.muted} />
            </TouchableOpacity>
          </View>
          <Text style={styles.subtitle}>{`${target.exchange}:${target.symbol}`}</Text>

          <ScrollView contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
            {!page && loading ? (
              <View style={styles.center}>
                <ActivityIndicator color={colors.brand} />
                <Text style={styles.centerText}>Asking the server for your lists…</Text>
              </View>
            ) : !page ? (
              <View style={styles.center}>
                <Text style={styles.error}>{failure ?? "Your watchlists did not answer, so nothing was changed."}</Text>
                <TouchableOpacity style={[styles.button, styles.buttonOn]} onPress={retry} accessibilityRole="button" accessibilityLabel="Try the lists again">
                  <Text style={styles.buttonOnText}>Try again</Text>
                </TouchableOpacity>
              </View>
            ) : (
              slots.map(info => {
                const listed = known(info.number);
                const working = busy === info.number;
                return (
                  <View key={info.number} style={styles.row}>
                    <View style={{ flex: 1 }}>
                      <Text style={styles.name}>{watchlistLabel(info)}</Text>
                      <Text style={styles.count}>{page ? `${info.count} of ${page.limit} stocks` : `${info.count} stocks`}</Text>
                      {rejected?.list === info.number ? (
                        <Text style={styles.error}>{rejected.message}</Text>
                      ) : null}
                    </View>
                    {working ? (
                      <ActivityIndicator color={colors.brand} />
                    ) : (
                      <TouchableOpacity
                        style={[
                          styles.button,
                          listed ? styles.buttonOut : styles.buttonOn,
                        ]}
                        onPress={() => (listed ? takeOut(info.number) : send(info.number))}
                        accessibilityRole="button"
                        accessibilityLabel={listed
                          ? `Take ${target.symbol} out of ${watchlistLabel(info)}`
                          : `Add ${target.symbol} to ${watchlistLabel(info)}`}
                      >
                        <Text style={[styles.buttonText, listed ? styles.buttonOutText : styles.buttonOnText]}>
                          {listed ? "Remove" : "Add"}
                        </Text>
                      </TouchableOpacity>
                    )}
                  </View>
                );
              })
            )}

            {page && roomForList ? (
              <TouchableOpacity
                style={styles.create}
                onPress={busy === "new" ? undefined : createAndAdd}
                accessibilityRole="button"
                accessibilityLabel={`Make a new watchlist and add ${target.symbol} to it`}
              >
                {busy === "new"
                  ? <ActivityIndicator color={colors.brand} />
                  : (
                    <View style={styles.createInner}>
                      <Ionicons name="add" size={16} color={colors.brand} />
                      <Text style={styles.createText}>New list, and put it there</Text>
                    </View>
                  )}
                {rejected?.list === "new" ? <Text style={styles.error}>{rejected.message}</Text> : null}
              </TouchableOpacity>
            ) : null}

            <Text style={styles.note}>
              {page
                ? `${page.maxLists} lists, ${page.limit} stocks each. Only a list this screen has read or just wrote offers taking the stock back out.`
                : "Nothing changes until a list is tapped."}
            </Text>
          </ScrollView>
        </View>
      </TouchableOpacity>
    </Modal>
  );
}

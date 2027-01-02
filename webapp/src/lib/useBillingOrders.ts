import { useEffect, useState } from "react";
import type { OrderRecord } from "../App";
import { fetchOrdersByIds } from "./db";

// Documents must load every selected ID, including selections outside the first
// page of the order list. Never print a partial startup cache.
export function useBillingOrders(ids: string[]) {
  const key = JSON.stringify([...new Set(ids)]);
  const [attempt, setAttempt] = useState(0);
  const [state, setState] = useState<{ key: string; rows: OrderRecord[]; error: boolean; loading: boolean }>({ key: "", rows: [], error: false, loading: true });
  useEffect(() => {
    let active = true;
    const selected = JSON.parse(key) as string[];
    setState({ key, rows: [], error: false, loading: true });
    void fetchOrdersByIds(selected).then(rows => {
      if (!active) return;
      const ordered = selected.map(id => rows.find(row => row.id === id)).filter((row): row is OrderRecord => Boolean(row));
      setState({ key, rows: ordered, loading: false, error: ordered.length !== selected.length });
    }).catch(() => { if (active) setState({ key, rows: [], error: true, loading: false }); });
    return () => { active = false; };
  }, [key, attempt]);
  return { rows: state.key === key ? state.rows : [], loading: state.key !== key || state.loading, error: state.error, retry: () => setAttempt(value => value + 1) };
}

import { createContext, useContext, useEffect, useState } from "react";
import type { Session } from "@supabase/supabase-js";
import { supabase } from "./supabaseClient";
import { refreshProcessContext, startProcess, traceQuery } from "./diagnostics";
import { clearRecoveryForOwner, readRecovery, writeRecovery } from "./recoveryStorage";
import { clearOcrRecovery } from "./ocrClient";
import {
  getOperationsBackendStatus,
  isMissingOperationsSchema,
  markOperationsMigrationRequired,
} from "./backendStatus";

export type UserRole = "administrator" | "operator";

export interface UserProfile {
  id: string;
  username: string;
  displayName: string;
  role: UserRole;
  active: boolean;
  avatarPath: string;
  employeeNumber: string;
  phone: string;
  department: string;
  position: string;
  birthDate: string;
  address: string;
  bio: string;
}

interface AuthValue {
  email: string;
  profile: UserProfile;
  signOut: () => void;
  updateProfile: (profile: UserProfile) => void;
}

const emptyProfile: UserProfile = {
  id: "",
  username: "",
  displayName: "",
  role: "operator",
  active: true,
  avatarPath: "",
  employeeNumber: "",
  phone: "",
  department: "",
  position: "",
  birthDate: "",
  address: "",
  bio: "",
};

export const AuthContext = createContext<AuthValue>({
  email: "",
  profile: emptyProfile,
  signOut: () => {},
  updateProfile: () => {},
});

export function useAuth() {
  return useContext(AuthContext);
}

// Deleting master data and orders is administrator-only: the delete policies
// added in migration 010 grant DELETE to administrators alone, so an operator
// pressing the button would only collect a permission error from the server.
// The browser check exists to keep the control honest, not to secure anything;
// the row level policy is the actual gate.
export function useCanDelete(): boolean {
  return useContext(AuthContext).profile.role === "administrator";
}

export function useSession() {
  const [session, setSession] = useState<Session | null>(null);
  const [profile, setProfile] = useState<UserProfile>(emptyProfile);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let cancelled = false;
    let sessionRevision = 0;
    let profileController: AbortController | null = null;

    const loadProfile = async (nextSession: Session | null, revision: number, signal: AbortSignal) => {
      const current = () => !cancelled && !signal.aborted && revision === sessionRevision;
      if (!nextSession) {
        if (current()) {
          setProfile(emptyProfile);
          setLoading(false);
        }
        return;
      }
      const cachedProfile = readRecovery<UserProfile>(nextSession.user.id, "profile-cache");
      if (!navigator.onLine && cachedProfile?.id === nextSession.user.id) {
        if (current()) { setProfile(cachedProfile); setLoading(false); }
        return;
      }

      const fallbackUsername =
        String(nextSession.user.user_metadata?.username ?? "").trim() ||
        (nextSession.user.email?.split("@")[0] ?? "operator");
      const fallbackRole: UserRole =
        nextSession.user.email === "operator@kiyometa.app" ||
        nextSession.user.user_metadata?.role === "administrator"
          ? "administrator"
          : "operator";

      type ProfileRow = {
        id: string; username: string; display_name: string; role: string; active: boolean;
        avatar_path?: string; employee_number?: string; phone?: string; department?: string;
        position?: string; birth_date?: string | null; address?: string; bio?: string;
      };
      let data: ProfileRow | null = null;
      let result = await supabase
        .from("profiles")
        .select("id, username, display_name, role, active, avatar_path, employee_number, phone, department, position, birth_date, address, bio")
        .eq("id", nextSession.user.id)
        .abortSignal(signal)
        .maybeSingle();
      if (!current()) return;
      // Keep old deployments usable while migration 006 is being rolled out.
      if (result.error?.code === "42703" || result.error?.code === "PGRST204") {
        result = await supabase
          .from("profiles")
          .select("id, username, display_name, role, active")
          .eq("id", nextSession.user.id)
          .abortSignal(signal)
          .maybeSingle();
      }
      data = result.data;
      if (result.error && isMissingOperationsSchema(result.error)) {
        markOperationsMigrationRequired();
      }

      if (current()) {
        const nextProfile = data ? {
          id: data.id,
          username: data.username,
          displayName: data.display_name || data.username,
          role: data.role as UserRole,
          active: data.active,
          avatarPath: data.avatar_path ?? "",
          employeeNumber: data.employee_number ?? "",
          phone: data.phone ?? "",
          department: data.department ?? "",
          position: data.position ?? "",
          birthDate: data.birth_date ?? "",
          address: data.address ?? "",
          bio: data.bio ?? "",
        } : readRecovery<UserProfile>(nextSession.user.id, "profile-cache") ?? {
          ...emptyProfile, id: nextSession.user.id, username: fallbackUsername,
          displayName: fallbackUsername, role: fallbackRole,
        };
        setProfile(nextProfile as UserProfile);
        if (data) { try { writeRecovery(nextSession.user.id, "profile-cache", nextProfile); } catch { /* recovery status */ } }
        setLoading(false);
      }
    };

    const applySession = (nextSession: Session | null) => {
      profileController?.abort();
      profileController = new AbortController();
      const revision = ++sessionRevision;
      setSession(nextSession);
      void loadProfile(nextSession, revision, profileController.signal);
    };
    const bootstrapRevision = sessionRevision;
    supabase.auth.getSession().then(async ({ data }) => {
      if (cancelled) return;
      let nextSession = data.session;
      if (nextSession && navigator.onLine) {
        const { error } = await supabase.auth.getUser();
        if (cancelled || bootstrapRevision !== sessionRevision) return;
        const invalidSession = error && (
          error.status === 401 || error.status === 403 || /invalid|expired|jwt|refresh token/i.test(error.message)
        );
        if (invalidSession) {
          await supabase.auth.signOut({ scope: "local" });
          nextSession = null;
        }
      }
      if (cancelled || bootstrapRevision !== sessionRevision) return;
      applySession(nextSession);
    });
    const { data: sub } = supabase.auth.onAuthStateChange((event, s) => {
      // getSession/getUser owns bootstrap. INITIAL_SESSION otherwise performs
      // the same profile read twice, and its late result can undo newer auth.
      if (cancelled || event === "INITIAL_SESSION") return;
      applySession(s);
    });

    return () => {
      cancelled = true;
      profileController?.abort();
      sub.subscription.unsubscribe();
    };
  }, []);

  return { session, profile, loading, updateProfile: setProfile };
}

export async function signIn(identity: string, password: string) {
  const processId = startProcess("auth.login");
  const normalized = identity.trim().toLowerCase();
  // Standard accounts use the stable internal email alias. Accounts whose
  // stored login email differs can sign in with that existing email directly.
  // This avoids exposing an anonymous username-to-email lookup RPC.
  const email = normalized.includes("@") ? normalized : `${normalized}@kiyometa.app`;

  const { error } = await supabase.auth.signInWithPassword({ email, password });
  if (error) throw error;
  await refreshProcessContext(processId);

  if (getOperationsBackendStatus() === "ready") {
    try {
      await traceQuery(supabase.rpc("record_audit_event", {
        p_action: "login",
        p_entity: "session",
        p_metadata: { source: "webapp" },
      }), processId, "auth.login.audit");
    } catch {
      // Login must not fail if audit logging is temporarily unavailable.
    }
  }
}

export async function signOut() {
  const processId = startProcess("auth.logout");
  const { data: currentSession } = await supabase.auth.getSession();
  const owner = currentSession.session?.user.id;
  if (getOperationsBackendStatus() === "ready") {
    try {
      await traceQuery(supabase.rpc("record_audit_event", {
        p_action: "logout",
        p_entity: "session",
        p_metadata: { source: "webapp" },
      }), processId, "auth.logout.audit");
    } catch {
      // Sign-out must not be blocked by audit availability.
    }
  }
  await supabase.auth.signOut();
  if (owner) {
    clearRecoveryForOwner(owner);
    clearOcrRecovery(owner);
  }
}

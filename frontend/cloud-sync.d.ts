export {};

declare global {
  interface ImportMeta {
    readonly env: {
      readonly VITE_SUPABASE_URL?: string;
      readonly VITE_SUPABASE_PUBLISHABLE_KEY?: string;
      readonly VITE_SUPABASE_ANON_KEY?: string;
    };
  }
  interface MainlineHomeStatus {
    enabled: boolean;
    port: number;
    localUrl: string;
    publicUrl?: string;
    token?: string;
    tunnel: {
      configured: boolean;
      connected: boolean;
      state: string;
      lastError?: string;
      lastConnectedAt?: string;
      publicEndpoint?: string;
      relayBaseUrl?: string;
      homeId?: string;
    };
  }

  interface Window {
    mainlineAccounts?: {
      list(): Promise<Array<{ profileKey: string; displayName: string; connected: boolean }>>;
      current(): Promise<unknown>;
      switchAccount(): Promise<unknown>;
      logout(): Promise<unknown>;
    };
    mainlineCloud?: {
      pair(options: { endpoint: string; pairCode: string }): Promise<{
        connected: boolean;
        endpoint: string;
        pairedAt: string;
      }>;
      sync(): Promise<{
        connected: boolean;
        columnOrderPending?: boolean;
        pulled: number;
        pushed: number;
        conflicts: number;
        lastSyncAt: string;
        attachmentMaintenance?: { uploadFailed?: number };
      }>;
      status(): Promise<{
        connected: boolean;
        endpoint?: string;
        pairedAt?: string;
        lastSyncAt?: string;
        disabled?: boolean;
        localOnly?: boolean;
      }>;
      disconnect(): Promise<{ connected: boolean }>;
      onRemoteApplied(listener: (result: {
        pulled: number;
        pushed: number;
        conflicts: number;
        lastSyncAt: string;
      }) => void): () => void;
    };
    mainlineHome?: {
      status(): Promise<MainlineHomeStatus>;
      setPublicUrl(publicUrl: string): Promise<MainlineHomeStatus>;
      configureTunnel(options: {
        relayBaseUrl: string;
        homeId: string;
        tunnelToken: string;
      }): Promise<MainlineHomeStatus>;
      restartTunnel(): Promise<MainlineHomeStatus>;
      disconnectTunnel(): Promise<MainlineHomeStatus>;
    };
  }
}

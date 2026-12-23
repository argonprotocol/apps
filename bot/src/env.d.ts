declare global {
  namespace NodeJS {
    interface ProcessEnv {
      PORT: string;
      BOT_WATCH_ONLY?: string;
      BIDDER_KEYPAIR_PATH: string;
      MINING_FUNDING_ACCOUNT_ID: string;
      KEYPAIR_PASSPHRASE?: string;
      LOCAL_RPC_URL: string;
      ARCHIVE_NODE_URL: string;
      BIDDING_RULES_PATH?: string;
      DATADIR: string;
      SESSION_MINI_SECRET: string;
      VAULT_OPERATOR_ADDRESS: string;
      VAULT_DELEGATE_KEYPAIR_PATH: string;
      ETHEREUM_BEACON_API_URL?: string;
      OLDEST_FRAME_ID_TO_SYNC?: string;
      ARGON_LOG_STORAGE?: string;
      ARGON_LOG_APIS?: string;
    }
  }
}

/** Node-free route constants shared by the Host and browser plugin halves. */

/** Plugin-owned status endpoint consumed by its browser half. */
export const OPENAI_CODEX_AUTH_STATUS_PATH = '/plugins/dsh-openai-codex/auth/status'
/** Same-origin invalidations for the existing status response. */
export const OPENAI_CODEX_USAGE_EVENTS_PATH = '/plugins/dsh-openai-codex/auth/usage-events'
/** Plugin-owned browser and device-code login endpoint consumed by its browser half. */
export const OPENAI_CODEX_AUTH_LOGIN_PATH = '/plugins/dsh-openai-codex/auth/login'
/** Stop a pending OAuth attempt without deleting a stored credential. */
export const OPENAI_CODEX_AUTH_CANCEL_PATH = '/plugins/dsh-openai-codex/auth/cancel'
/** Plugin-owned logout endpoint consumed by its browser half. */
export const OPENAI_CODEX_AUTH_LOGOUT_PATH = '/plugins/dsh-openai-codex/auth/logout'

/** Live Codex search preference shared with the browser settings page. */
export const OPENAI_CODEX_SEARCH_SETTINGS_PATH = '/plugins/dsh-openai-codex/search-settings'

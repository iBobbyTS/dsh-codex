import { ToolArgsError } from '@deepseek-ai/dsh-tools'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'

const text = (description: string) => ({ type: 'string', description } as const)
const requiredText = (description: string) => ({ ...text(description), required: true } as const)
const integer = (description: string) => ({ type: 'integer', description } as const)
const requiredInteger = (description: string) => ({ ...integer(description), required: true } as const)
const enumeration = <const T extends readonly string[]>(values: T, description: string) => ({
  type: 'string', enum: values, description,
} as const)
const operations = <const T extends ParameterSchemaSpec>(description: string, properties: T) => ({
  type: 'array', description, items: { type: 'object', properties, additionalProperties: false },
} as const)

const query = {
  q: requiredText('Search terms.'),
  recency: integer('Restrict results to this many recent days.'),
  domains: { type: 'array', items: text('Domain name.'), description: 'Restrict results to these domains.' },
} as const satisfies ParameterSchemaSpec

const reference = requiredText('A reference ID from an earlier web_run result or a URL.')
const date = text('Date in YYYY-MM-DD format.')

/** The standalone Codex search endpoint accepts the same command object as its web.run tool. */
export const WEB_RUN_PARAMETERS = {
  search_query: operations('Search the public web. Supply up to four queries.', query),
  literature_search_query: operations('Search for scientific papers. Open relevant papers and cite primary sources.', query),
  image_query: operations('Search for pictures.', query),
  open: operations('Open pages and position the result near a requested line.', {
    ref_id: reference,
    lineno: integer('Optional line number.'),
  }),
  click: operations('Open numbered links from an earlier page result.', {
    ref_id: requiredText('Reference ID of the page containing the numbered link.'),
    id: requiredInteger('Link number shown in the page result.'),
  }),
  find: operations('Find text within a page.', { ref_id: reference, pattern: requiredText('Text to find.') }),
  screenshot: operations('Capture a PDF page.', {
    ref_id: reference,
    pageno: requiredInteger('Zero-based page number.'),
  }),
  finance: operations('Look up market prices by ticker.', {
    ticker: requiredText('Ticker symbol.'),
    type: { ...enumeration(['equity', 'fund', 'crypto', 'index'], 'Asset type.'), required: true },
    market: text('Three-letter country code, OTC, or an empty string for cryptocurrency.'),
  }),
  weather: operations('Get a weather forecast for a location.', {
    location: requiredText('Location, such as city, region, and country.'),
    start: date,
    duration: integer('Number of forecast days. The backend defaults to seven.'),
  }),
  sports: operations('Look up a sports schedule or standings.', {
    tool: enumeration(['sports'], 'Optional sports tool selector.'),
    fn: { ...enumeration(['schedule', 'standings'], 'Sports operation.'), required: true },
    league: { ...enumeration(['nba', 'wnba', 'nfl', 'nhl', 'mlb', 'epl', 'ncaamb', 'ncaawb', 'ipl'], 'Sports league.'), required: true },
    team: text('Team abbreviation.'),
    opponent: text('Opponent abbreviation.'),
    date_from: date,
    date_to: date,
    num_games: integer('Maximum number of games.'),
    locale: text('Optional locale.'),
  }),
  time: operations('Get the local time at a UTC offset.', {
    utc_offset: requiredText('UTC offset in ±HH:MM format.'),
  }),
  response_length: enumeration(['short', 'medium', 'long'], 'Length of the answer returned by Codex.'),
} as const satisfies ParameterSchemaSpec

export type WebRunCommands = InferArgs<typeof WEB_RUN_PARAMETERS>

/** Check unsigned integers and the search batch limit beyond the DSH schema validator. */
export function validateWebRunCommands(commands: WebRunCommands): void {
  const issues: string[] = []
  for (const [name, items] of Object.entries(commands)) {
    if (!Object.hasOwn(WEB_RUN_PARAMETERS, name)) {
      issues.push(`Unknown search command ${name}.`)
      continue
    }
    if (!Array.isArray(items)) continue
    for (const [index, item] of items.entries()) {
      for (const [key, value] of Object.entries(item as Record<string, unknown>)) {
        if (typeof value === 'number' && (!Number.isSafeInteger(value) || value < 0)) {
          issues.push(`${name}[${index}].${key} must be a non-negative safe integer.`)
        }
      }
    }
  }
  const count = commands.search_query?.length ?? 0
  if (count > 4) issues.push('search_query accepts at most four queries.')
  if (count === 4 && (commands.response_length === undefined || commands.response_length === 'short')) {
    issues.push('For four search queries, set response_length to medium or long.')
  }
  if (issues.length > 0) throw new ToolArgsError(issues)
}

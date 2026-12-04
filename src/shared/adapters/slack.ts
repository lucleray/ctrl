import { host, segments, type ResourceAdapter, type ResourceType } from "./adapter"

function slackChannelPath(url: URL) {
  const h = host(url)
  if (!h.endsWith(".slack.com") || h === "app.slack.com") return null
  const [archives, channel, message] = segments(url)
  if (archives !== "archives" || !channel || !/^[CGD][A-Z0-9]{6,}$/.test(channel)) return null
  // Enterprise Grid serves one channel from several hosts (acme.slack.com, acme.enterprise.slack.com),
  // and channel ids are unique across the grid: key on the channel alone.
  const workspace = h.slice(0, -".slack.com".length).replace(/\.enterprise$/, "")
  return { workspace, channel, message }
}

/** "1791466124.100259" → "p1791466124100259" */
const slackPermalinkTs = (ts: string) => `p${ts.replace(".", "")}`

const slackThread: ResourceType = {
  id: "slack-thread",
  label: "Slack threads",
  icon: "thread",
  parse(url) {
    const c = slackChannelPath(url)
    const p = c?.message?.match(/^p(\d{10})(\d{6})$/)
    if (!c || !p) return null
    // A reply's link carries its thread's root: collapse replies into their thread.
    const root = url.searchParams.get("thread_ts")
    const ts = root && /^\d{10}\.\d{6}$/.test(root) ? root : `${p[1]}.${p[2]}`
    return {
      identity: `${c.channel}/${ts}`,
      url: `https://${c.workspace}.slack.com/archives/${c.channel}/${slackPermalinkTs(ts)}`,
      data: { workspace: c.workspace, channel: c.channel, ts },
    }
  },
  describe: (d) => ({
    title: `Thread · ${new Date(Number(d.ts.split(".")[0]) * 1000).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}`,
    subtitle: `${d.workspace} · ${d.channel}`,
  }),
}

const slackChannel: ResourceType = {
  id: "slack-channel",
  label: "Slack channels",
  icon: "hash",
  parse(url) {
    const c = slackChannelPath(url)
    if (!c || c.message) return null
    return {
      identity: c.channel,
      url: `https://${c.workspace}.slack.com/archives/${c.channel}`,
      data: { workspace: c.workspace, channel: c.channel },
    }
  },
  describe: (d) => ({ title: d.channel, subtitle: d.workspace }),
}

/** Links only: no live details. */
export const slack: ResourceAdapter = {
  id: "slack",
  name: "Slack",
  description: "Thread and channel links, titled from their URL",
  types: [slackThread, slackChannel],
}

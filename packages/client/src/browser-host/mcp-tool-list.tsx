import React from "react";
import { Icon } from "@duya/ui/primitives";
import type { RemoteMcpTool } from "../mcp-connection-port";

// UI summaries for the documented GitHub tools. The mounted inventory alone controls which tools are listed.
// https://github.com/github/github-mcp-server
const githubDescriptions: ReadonlyMap<string, readonly [string, string]> = new Map([
  ["get_me", ["Show the GitHub account used by this connection.", "查看当前连接使用的 GitHub 账户。"]],
  ["get_file_contents", ["Read a file or list the contents of a repository directory.", "读取仓库文件或列出目录内容。"]],
  ["get_commit", ["Inspect a commit and its changes.", "查看一次提交及其变更。"]],
  ["list_commits", ["Browse the commit history of a repository.", "浏览仓库的提交历史。"]],
  ["list_branches", ["List branches in a repository.", "列出仓库的分支。"]],
  ["issue_read", ["Read an issue, its comments, or related details.", "查看 Issue、评论或相关详情。"]],
  ["list_issues", ["Browse the issues in a repository.", "浏览仓库中的 Issue。"]],
  ["search_issues", ["Find issues that match a GitHub search query.", "按搜索条件查找 Issue。"]],
  ["pull_request_read", ["Inspect a pull request, including its changes and reviews.", "查看 PR 的详情、变更和评审。"]],
  ["list_pull_requests", ["Browse pull requests in a repository.", "浏览仓库中的 PR。"]],
  ["search_pull_requests", ["Find pull requests that match a GitHub search query.", "按搜索条件查找 PR。"]],
  ["search_repositories", ["Find repositories that match a GitHub search query.", "按搜索条件查找仓库。"]],
  ["issue_write", ["Create a new issue after approval.", "确认后创建新的 Issue。"]],
  ["add_issue_comment", ["Post a comment after approval.", "确认后发表评论。"]],
  ["create_pull_request", ["Open a pull request after approval.", "确认后创建 PR。"]],
  ["search_code", ["Search code across GitHub repositories you can access.", "在有权访问的 GitHub 仓库中搜索代码。"]],
]);

export function McpToolList({ tools, readOnly = false, github = false, zh }: {
  tools: readonly RemoteMcpTool[]; readOnly?: boolean; github?: boolean; zh: boolean;
}) {
  const writes = tools.filter(tool => tool.write);
  const reads = tools.filter(tool => !tool.write);
  const label = zh ? (readOnly || writes.length ? "读取" : "工具") : (readOnly || writes.length ? "Read" : "Tools");
  return <div className="duya-connector-tool-scroll" role="group" aria-label={zh ? "MCP 工具" : "MCP tools"}>
    {[[label, reads], ...(writes.length ? [[zh ? "写入 · 每次确认" : "Write · approval required", writes]] : [])]
      .map(([title, group]) => ({ title: title as string, group: group as readonly RemoteMcpTool[] }))
      .filter(({ group }) => group.length)
      .map(({ title, group }) => <details key={title} open={title === label}>
      <summary>
        <span>{title} <small className="duya-settings-description">{group.length}</small></span>
        <Icon name="chevron" size="sm" />
      </summary>
      <dl className="duya-connector-tool-list">
        {group.map(({ name, description }) => {
          const summary = description?.trim() || (github ? githubDescriptions.get(name)?.[zh ? 1 : 0] : undefined);
          return <div key={name} className="duya-connector-tool-row">
            <dt>{name}</dt>
            <dd className="duya-settings-description">{summary || (zh ? "服务未提供说明" : "No description provided")}</dd>
          </div>;
        })}
      </dl>
    </details>)}
  </div>;
}

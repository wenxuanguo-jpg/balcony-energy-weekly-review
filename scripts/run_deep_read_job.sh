#!/usr/bin/env bash
# Run from GitHub Actions. The Gemini key stays in the environment and is only
# read by deep_read.py. This script never prints the environment.
set -euo pipefail
umask 077

if [ "$#" -ne 1 ]; then
  echo "usage: run_deep_read_job.sh generate|publish" >&2
  exit 2
fi

cd "$(dirname "$0")/.."
: "${RUNNER_TEMP:=/tmp}"
: "${GITHUB_REPOSITORY:?}"
issue="${ISSUE_NUMBER:?}"
if ! [[ "$issue" =~ ^[1-9][0-9]{0,6}$ ]]; then
  echo "invalid issue number" >&2
  exit 1
fi

cp scripts/deep_read.py "$RUNNER_TEMP/deep_read.py"
py() { python "$RUNNER_TEMP/deep_read.py" "$@"; }

export GIT_TERMINAL_PROMPT=0
git config --local user.name "github-actions[bot]"
git config --local user.email "41898282+github-actions[bot]@users.noreply.github.com"

owner="${GITHUB_REPOSITORY%%/*}"
name="${GITHUB_REPOSITORY#*/}"
preview="https://${owner}.github.io/${name}/?draft=${issue}"
draft_branch="draft-deep-read-${issue}"
publish_branch="publish-deep-read-${issue}"

comment_file() {
  gh issue comment "$issue" --body-file "$1"
}

fail_comment() {
  py failure-comment --reason-file "$1" --out "$RUNNER_TEMP/comment.md"
  comment_file "$RUNNER_TEMP/comment.md" || true
}

require_association() {
  local value="$1"
  case "$value" in
    OWNER|MEMBER|COLLABORATOR) return 0 ;;
  esac
  printf '%s\n' "只有仓库维护者可以让这个流程调用 Gemini 或发布精读。" > "$RUNNER_TEMP/reason.txt"
  fail_comment "$RUNNER_TEMP/reason.txt"
  exit 1
}

push_branch() {
  local branch="$1"
  if git fetch origin "$branch" >/dev/null 2>&1; then
    git push --force-with-lease="refs/heads/${branch}:refs/heads/${branch}" origin "HEAD:refs/heads/${branch}"
  else
    git push -u origin "HEAD:refs/heads/${branch}"
  fi
}

open_pr() {
  local branch="$1"
  local title="$2"
  local body_file="$3"
  local existing
  existing="$(gh pr list --repo "$GITHUB_REPOSITORY" --head "${owner}:${branch}" --base main --state open --json url --jq '.[0].url // empty')"
  if [ -n "$existing" ]; then
    gh pr edit "$existing" --title "$title" --body-file "$body_file" >/dev/null
    printf '%s\n' "$existing"
    return 0
  fi
  gh pr create --repo "$GITHUB_REPOSITORY" --base main --head "$branch" --title "$title" --body-file "$body_file"
}

generate_job() {
  local assoc
  assoc="$(gh api "repos/${GITHUB_REPOSITORY}/issues/${issue}" --jq .author_association)"
  require_association "$assoc"
  gh issue view "$issue" --json title,body > "$RUNNER_TEMP/issue.json"
  ISSUE_PATH="$RUNNER_TEMP/issue.json" BODY_PATH="$RUNNER_TEMP/body.md" python - <<'PY'
import json, os, sys
from pathlib import Path
data = json.loads(Path(os.environ["ISSUE_PATH"]).read_text(encoding="utf-8"))
title = data.get("title") or ""
if not title.startswith("精读请求"):
    print("issue title is not a deep-read request", file=sys.stderr)
    sys.exit(1)
Path(os.environ["BODY_PATH"]).write_text(data.get("body") or "", encoding="utf-8")
PY
  set +e
  py generate --body-file "$RUNNER_TEMP/body.md" --issue-number "$issue" --out "$RUNNER_TEMP/draft.json" 2>"$RUNNER_TEMP/reason.txt"
  local code=$?
  set -e
  if [ "$code" -ne 0 ]; then
    fail_comment "$RUNNER_TEMP/reason.txt"
    exit "$code"
  fi
  py assert-draft --draft "$RUNNER_TEMP/draft.json" --issue-number "$issue"
  py draft-pr-body --draft "$RUNNER_TEMP/draft.json" --preview "$preview" --out "$RUNNER_TEMP/pr.md"

  git fetch origin main
  git checkout -B "$draft_branch" origin/main
  mkdir -p data/drafts
  cp "$RUNNER_TEMP/draft.json" "data/drafts/issue-${issue}.json"
  py assert-draft --draft "data/drafts/issue-${issue}.json" --issue-number "$issue"
  git add -- "data/drafts/issue-${issue}.json"
  if git diff --cached --quiet; then
    echo "Draft file matches the existing commit."
  else
    local staged
    staged="$(git diff --cached --name-only)"
    if [ "$staged" != "data/drafts/issue-${issue}.json" ]; then
      echo "refusing to commit unexpected draft paths" >&2
      exit 1
    fi
    git commit -m "Add deep-read draft for issue #${issue}"
  fi
  if ! push_branch "$draft_branch"; then
    printf '%s\n' "未能把草稿推送到 GitHub。请把仓库 Settings → Actions → General → Workflow permissions 设为 Read and write permissions，然后重跑这个工作流。" > "$RUNNER_TEMP/reason.txt"
    fail_comment "$RUNNER_TEMP/reason.txt"
    exit 1
  fi

  local pr_url
  pr_url="$(open_pr "$draft_branch" "精读草稿 #${issue}" "$RUNNER_TEMP/pr.md")"
  py ready-comment --draft "$RUNNER_TEMP/draft.json" --pr "$pr_url" --preview "$preview" --out "$RUNNER_TEMP/comment.md"
  comment_file "$RUNNER_TEMP/comment.md"
}

publish_job() {
  local assoc user_type title code
  if [ -z "${COMMENT_ID:-}" ]; then
    echo "missing comment id" >&2
    exit 1
  fi
  user_type="$(gh api "repos/${GITHUB_REPOSITORY}/issues/comments/${COMMENT_ID}" --jq .user.type)"
  if [ "$user_type" = "Bot" ]; then
    echo "Ignoring a bot comment."
    exit 0
  fi
  assoc="$(gh api "repos/${GITHUB_REPOSITORY}/issues/comments/${COMMENT_ID}" --jq .author_association)"
  require_association "$assoc"
  gh api "repos/${GITHUB_REPOSITORY}/issues/comments/${COMMENT_ID}" --jq .body > "$RUNNER_TEMP/comment.txt"
  set +e
  py check-comment --file "$RUNNER_TEMP/comment.txt"
  code=$?
  set -e
  if [ "$code" -eq 3 ]; then
    echo "Comment is not exactly /publish."
    exit 0
  fi
  if [ "$code" -ne 0 ]; then
    exit "$code"
  fi
  title="$(gh issue view "$issue" --json title --jq .title)"
  case "$title" in
    精读请求*) ;;
    *)
      echo "Issue is not a deep-read request."
      exit 0
      ;;
  esac

  git fetch origin main
  if ! git fetch origin "$draft_branch"; then
    printf '%s\n' "还没有草稿。请先提交精读请求并等草稿生成完成，再回复 /publish。" > "$RUNNER_TEMP/reason.txt"
    fail_comment "$RUNNER_TEMP/reason.txt"
    exit 1
  fi
  git show "origin/${draft_branch}:data/drafts/issue-${issue}.json" > "$RUNNER_TEMP/draft.json"
  py assert-draft --draft "$RUNNER_TEMP/draft.json" --issue-number "$issue"

  git checkout -B "$publish_branch" origin/main
  py summary --draft "$RUNNER_TEMP/draft.json" --repo-root . --out "$RUNNER_TEMP/summary.json"
  py publish --draft "$RUNNER_TEMP/draft.json" --repo-root . --result-out "$RUNNER_TEMP/result.txt"
  local result
  result="$(tr -d '\r\n' < "$RUNNER_TEMP/result.txt")"
  if [ "$result" = "unchanged" ]; then
    printf '%s\n' "这次草稿和线上该周精读合并后没有变化，没有新的发布提交。页面保持原样。" > "$RUNNER_TEMP/comment.md"
    comment_file "$RUNNER_TEMP/comment.md"
    exit 0
  fi
  case "$result" in
    data/condensed-20[0-9][0-9]-[0-9][0-9]-[0-9][0-9].json) ;;
    *)
      echo "refusing unexpected publish path" >&2
      exit 1
      ;;
  esac
  git add -- "$result"
  local staged date pr_url
  staged="$(git diff --cached --name-only)"
  if [ "$staged" != "$result" ]; then
    echo "refusing to commit unexpected publish paths" >&2
    exit 1
  fi
  date="${result#data/condensed-}"
  date="${date%.json}"
  git commit -m "Publish deep reads for ${date} from issue #${issue}"
  if ! push_branch "$publish_branch"; then
    printf '%s\n' "未能把发布提交推送到 GitHub。请把仓库 Settings → Actions → General → Workflow permissions 设为 Read and write permissions，然后重跑。" > "$RUNNER_TEMP/reason.txt"
    fail_comment "$RUNNER_TEMP/reason.txt"
    exit 1
  fi
  printf '%s\n' "待确认发布。合并后才会替换线上「本周精读」。候选和页面样式不变。" > "$RUNNER_TEMP/pr.md"
  pr_url="$(open_pr "$publish_branch" "发布精读 ${date}" "$RUNNER_TEMP/pr.md")"
  py publish-comment --summary "$RUNNER_TEMP/summary.json" --pr "$pr_url" --out "$RUNNER_TEMP/comment.md"
  gh pr edit "$pr_url" --body-file "$RUNNER_TEMP/comment.md" >/dev/null
  comment_file "$RUNNER_TEMP/comment.md"
}

case "$1" in
  generate) generate_job ;;
  publish) publish_job ;;
  *)
    echo "usage: run_deep_read_job.sh generate|publish" >&2
    exit 2
    ;;
esac

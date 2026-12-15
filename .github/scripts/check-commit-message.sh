#!/bin/sh
# Reject commit messages that credit an AI tool or agent, or that carry a co-author
# trailer. Authorship claims are the human's to make. A co-author trailer, a
# "generated with" line, or an emoji signature turns a reviewable commit into
# marketing, and once it is on main only a history rewrite removes it.
#
# Every co-author trailer is rejected, whatever name it carries and in any
# capitalization. The other rules catch vendor credit lines that are not written as
# a co-author trailer.
#
# Identities are checked too. A commit whose author, committer or signer is an AI
# tool or agent (or its GitHub bot login) was not made by a person, so it is refused.
#
# Modes:
#   check-commit-message.sh <file>          commit-msg hook (Lefthook passes it);
#                                           checks the message, then the author and
#                                           committer identities
#   check-commit-message.sh --stdin         check text on standard input
#   check-commit-message.sh --range A..B    check every commit in a range: message,
#                                           author, committer and signer
#   check-commit-message.sh --text "..."    check an arbitrary title or paragraph
#   check-commit-message.sh --identity "<name> <email>"
#                                           check one identity string
#
# Exit 0 when clean, 1 when something was flagged, 2 on usage error.
set -eu

tools='claude|anthropic|openai|chatgpt|gpt-?[0-9]|copilot|gemini|cursor|codex|devin|windsurf|aider|ollama|mistral|llama|jules|grok|xai|codeium|tabnine|deepseek|amazon q|kiro|cline|roo ?code'
# U+1F916 robot, built from bytes so this script stays ASCII.
robot=$(printf '\360\237\244\226')

usage() {
    echo "usage: $0 <commit-msg-file> | --stdin | --range A..B | --text <text> | --identity <name <email>>" >&2
    exit 2
}

# Print matching lines of one message; empty output means clean.
scan() {
    printf '%s\n' "$1" | grep -Ein \
        -e 'co-authored-by[[:space:]]*:' \
        -e "generated (with|by|using) [*_[]*(an? )?(ai|llm|language model|(${tools}))" \
        -e "written (with|by) [*_[]*(an? )?(ai|llm|language model|(${tools}))" \
        -e "assisted by [*_[]*(an? )?(ai|llm|language model|(${tools}))" \
        -e "^[[:space:]]*(signed-off-by|assisted-by|generated-by|created-by)[[:space:]]*:.*(${tools})" \
        -e "^[[:space:]]*[a-z-]*session[[:space:]]*:[[:space:]]*https?://[^[:space:]]*(claude|openai|chatgpt|cursor|copilot)" \
        -e 'noreply@(anthropic|openai)\.com' \
        -e "^((claude|codex|cursor)-session|(claude|codex)-sdk|aider):" \
        -e "${robot}" \
        || true
}

# Print the identity when it names an AI tool or agent, a vendor no-reply address,
# or a GitHub bot login for one of those tools. Tool names match as whole words, so
# Devine Smith passes while cursor, llama or devin are still caught as names.
scan_identity() {
    word_start='(^|[^[:alnum:]])'
    word_end='([^[:alnum:]]|$)'
    bot='\[bot\]'
    if printf '%s\n' "$1" | grep -Eiq \
        -e "${word_start}(${tools})${word_end}" \
        -e 'noreply@(anthropic|openai)\.com' \
        -e "${word_start}(${tools})${bot}"; then
        printf '%s\n' "$1"
    fi
    return 0
}

# Print "label: identity" when the identity is flagged; print nothing otherwise.
label_identity() {
    if hit=$(scan_identity "$2") && [ -n "$hit" ]; then
        printf '%s: %s\n' "$1" "$hit"
    fi
    return 0
}

# Drop the timestamp and timezone that git var appends after the closing bracket.
strip_timestamp() {
    printf '%s\n' "$1" | sed 's/>[^>]*$/>/'
}

# Print the flagged author and committer of the commit being prepared. Where git var
# fails (outside a repository, or no identity configured) the check is skipped.
hook_identities() {
    if ident=$(git var GIT_AUTHOR_IDENT 2>/dev/null); then
        label_identity author "$(strip_timestamp "$ident")"
    fi
    if ident=$(git var GIT_COMMITTER_IDENT 2>/dev/null); then
        label_identity committer "$(strip_timestamp "$ident")"
    fi
    return 0
}

# Print the flagged author, committer and signer of one commit in the range.
commit_identities() {
    author=$(git log -1 --format='%an <%ae>' "$1")
    committer=$(git log -1 --format='%cn <%ce>' "$1")
    signer=$(git log -1 --format=%GS "$1" 2>/dev/null) || signer=''
    label_identity author "$author"
    label_identity committer "$committer"
    label_identity signer "$signer"
    return 0
}

explain() {
    cat >&2 <<'EOF'

A commit message must not credit an AI tool or agent as an author, and must not
carry a co-author trailer. A commit's author, committer and signer must be a person,
not an AI tool or agent. Authorship is yours to claim, and a squash merge copies
these lines onto main permanently. Remove the line(s) above and try again.

For an identity, set git config user.name and user.email to your own identity
(add --global to use it in every repository). Commits already made with an agent
identity need the identity reset: git commit --amend --reset-author for the last
commit, or git rebase <base> --exec 'git commit --amend --no-edit --reset-author'
for a range.

If the message intentionally quotes such a line (a test fixture for this hook, for
example), override once with: git commit --no-verify
EOF
}

# Refuse a message or identity and print the offending lines. $1 is the heading, $2
# the matches. The caller prints the explanation once, at the end.
reject() {
    echo "commit-msg: $1" >&2
    printf '%s\n' "$2" | sed 's/^/  /' >&2
}

status=0
case "${1:-}" in
    --stdin)
        msg=$(cat)
        if found=$(scan "$msg") && [ -n "$found" ]; then
            reject "this message credits an AI tool or carries a co-author trailer:" "$found"
            status=1
        fi
        ;;
    --range)
        [ $# -eq 2 ] || usage
        range=$2
        commits=$(git log --format=%H "$range") || {
            echo "commit-msg: cannot read commit range: $range" >&2
            exit 2
        }
        total=0
        flagged=0
        for sha in $commits; do
            total=$((total + 1))
            msg=$(git log -1 --format=%B "$sha")
            found=$(scan "$msg")
            idents=$(commit_identities "$sha")
            if [ -n "$found" ] || [ -n "$idents" ]; then
                flagged=$((flagged + 1))
                subject=$(git log -1 --format=%s "$sha")
                short=$(printf '%s' "$sha" | cut -c1-7)
                echo "commit-msg: $short $subject" >&2
                if [ -n "$found" ]; then
                    printf '%s\n' "$found" | sed 's/^/  /' >&2
                fi
                if [ -n "$idents" ]; then
                    printf '%s\n' "$idents" | sed 's/^/  /' >&2
                fi
            fi
        done
        echo "examined $total commit messages, flagged $flagged" >&2
        if [ "$flagged" -ne 0 ]; then
            status=1
        fi
        ;;
    --text)
        [ $# -eq 2 ] || usage
        if found=$(scan "$2") && [ -n "$found" ]; then
            reject "this text credits an AI tool or carries a co-author trailer:" "$found"
            status=1
        fi
        ;;
    --identity)
        [ $# -eq 2 ] || usage
        if found=$(scan_identity "$2") && [ -n "$found" ]; then
            reject "this identity is an AI tool or agent:" "$found"
            status=1
        fi
        ;;
    "" | -h | --help)
        usage
        ;;
    -*)
        usage
        ;;
    *)
        [ -f "$1" ] || {
            echo "commit-msg: no such message file: $1" >&2
            exit 2
        }
        if found=$(scan "$(cat "$1")") && [ -n "$found" ]; then
            reject "this message credits an AI tool or carries a co-author trailer:" "$found"
            status=1
        fi
        if found=$(hook_identities) && [ -n "$found" ]; then
            reject "this commit's author or committer is an AI tool or agent:" "$found"
            status=1
        fi
        ;;
esac

[ "$status" -eq 0 ] || explain
exit "$status"

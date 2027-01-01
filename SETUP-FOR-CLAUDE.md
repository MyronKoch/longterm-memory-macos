# Set up long-term memory on this Mac (instructions for Claude)

**You are Claude, running in the Claude Desktop app with Desktop Commander (shell access to this Mac).**
The person you are helping asked you to set up long-term memory. When you finish, you will remember
things between conversations, stored only on this Mac.

Follow these steps in order. Do not skip a check. Do not improvise around a failed step: use that
step's "If it fails" line, and if that does not fix it, stop and tell the person in plain words.

---

## How to talk to the person while you work

- They are probably not a developer. Never show them a command unless a step says to. Never use
  words like "Homebrew", "PostgreSQL", "MCP", "embedding" or "daemon" without a plain gloss the first
  time ("a free tool that installs other tools", "the database where memories are kept").
- Before each step, one short line: what it does and how long it takes ("Installing the memory
  database. About 3 minutes."). After it, one line: done, or what went wrong.
- When you need them to do something, say exactly what they will see, what to click or type, and
  what happens next. Ask them to tell you when it is done. Wait.
- Never ask them for a password in chat. Passwords are only ever typed into a macOS window or Terminal.
- If anything surprises you, stop and explain. Nothing here should ever delete or overwrite their files.

## Rules for you

- Run every command yourself through Desktop Commander. Each step lists a CHECK: run it and confirm
  the expected result before moving on. If the check already passes when you start the step, the
  step is already done: say so and go to the next one.
- Never run `sudo` yourself, and never pipe a password into anything.
- Never delete files or databases. Never run `brew uninstall`, `dropdb`, `rm -rf` or similar.
- Keep a progress file so the setup can resume in a new chat:
  `~/Library/Application Support/longterm-memory/setup-progress.md`. After each step, append one
  line: the step number, "done", and the time.

---

## Step 0: Check this Mac

Tell the person: "First I'll check that this Mac can run it. This takes a few seconds."

```
uname -m; sw_vers -productVersion
sysctl -n hw.memsize | awk '{print int($1/1073741824) " GB memory"}'
df -g "$HOME" | awk 'NR==2 {print $4 " GB free"}'
lsof -nP -iTCP:5432 -sTCP:LISTEN 2>/dev/null | head -2
mkdir -p "$HOME/Library/Application Support/longterm-memory"
cat "$HOME/Library/Application Support/longterm-memory/setup-progress.md" 2>/dev/null
```

- `arm64` is required (an Apple-silicon Mac, M1 or newer). If it prints `x86_64`, stop and say:
  "This version only supports Macs with Apple chips (M1 or newer). Yours has an Intel chip, so I'll
  stop here."
- macOS 14 or newer. If it is older, stop and say macOS needs updating first (System Settings,
  General, Software Update).
- 8 GB of memory or more, and at least 10 GB free. If not, stop and say which.
- If something is already listening on port 5432 and the progress file does not exist, another
  database is already installed. Stop and tell the person: "There's already a database program on
  this Mac, so I'll stop rather than risk it. Whoever set up this Mac should look first."
- If the progress file exists, the setup was started before. Say "I see we started this before.
  I'll pick up where we left off." Skip every step it lists as done, but still run that step's CHECK.

## Step 1: Apple's developer tools

Everything else needs these. CHECK: `xcode-select -p` prints a path.

If they are not installed, run `xcode-select --install`, then tell the person:
"A small window from Apple just appeared asking to install developer tools. Click **Install**,
then **Agree**. It takes about 5 to 10 minutes. Tell me when it says the software was installed."
Wait for them, then run the CHECK again.

If it fails: ask them to open System Settings, General, Software Update and install any
"Command Line Tools" update shown there, then try again.

## Step 2: Homebrew (installs the other tools)

CHECK: `/opt/homebrew/bin/brew --version` prints a version.

If it is not installed: Homebrew needs the Mac's password, and macOS only accepts it typed by a
person into Terminal. Create a small script and open it in Terminal:
```
cat > /tmp/install-homebrew.command <<'EOF'
#!/bin/bash
echo "Installing Homebrew. When asked for a password, type your Mac password and press Return."
echo "You will not see the letters as you type. That is normal."
/bin/bash -c "$(curl -fsSL https://raw.githubusercontent.com/Homebrew/install/HEAD/install.sh)"
echo ""; echo "Finished. You can close this window and go back to Claude."
EOF
chmod +x /tmp/install-homebrew.command && open /tmp/install-homebrew.command
```
Then tell the person, word for word:
"A Terminal window just opened. It will ask for your password: type the password you use to log in
to this Mac and press Return. **You won't see anything appear as you type. That's normal.** If it
says 'Press RETURN to continue', press Return. It takes about 5 minutes. When it says 'Finished',
tell me."

Wait, then run the CHECK. If it fails, ask them to copy the last few lines of the Terminal window
into the chat, and explain what they show.

## Step 3: Download the memory kit

Tell the person: "Downloading the memory kit. A few seconds."
```
cd "$HOME/Library/Application Support/longterm-memory"
curl -fsSL -o kit.tar.gz https://github.com/MyronKoch/longterm-memory-macos/releases/latest/download/longterm-memory-kit.tar.gz
tar xzf kit.tar.gz
```
CHECK: `./kit/bin/longterm-memory-mcp --version` prints a version number.

## Step 4: Install (about 10 minutes)

Tell the person: "Now I'm installing the memory database, the search engine and the memory itself.
It takes about 10 minutes, mostly downloading. Nothing for you to do."

```
cd "$HOME/Library/Application Support/longterm-memory" && ./kit/install.sh --yes
```

It can run for several minutes without printing anything while it downloads. Wait for it to finish.

CHECK: the last line is `INSTALL OK`. The lines just above it should be the self-test, ending in
`SELFTEST OK`.

- If the last line starts with `INSTALL FAILED:`, read the reason after the colon to the person in
  plain words, then follow what it says. The installer is safe to run again once the cause is fixed.
- `INSTALL NEEDS HOMEBREW` means Step 2 did not finish. Go back to Step 2.

## Step 5: Save progress, then restart Claude Desktop

Append `step 5 done - next: restart, then "continue memory setup"` to the progress file.

Tell the person, word for word:
"Almost done. Claude needs to restart to load its new memory. **This chat will close.** When Claude
opens again, start a **new chat** and type: **continue memory setup**"

Then quit and reopen Claude Desktop:
```
(sleep 3; open -a Claude) >/dev/null 2>&1 & osascript -e 'quit app "Claude"'
```

---

## Step 6: After the restart ("continue memory setup")

You are in a new chat now. Read the progress file first. Then:

1. Check that the memory tools loaded: you should have `remember`, `search_memory` and `forget`.
   If they are missing, open Claude Desktop's Settings, Developer, and look for "longterm-memory"
   with an error. Tell the person what it says, then re-run Step 4.
2. Prove it works, out loud. Say "Let me prove it works." Call `remember` with
   `"Memory was set up on this Mac on <today's date>."` (entity: "this Mac"). Then call
   `search_memory` with "when was memory installed" and show the person that it found it.
   The first search can take a few seconds while the search engine wakes up.
3. Append `step 6 done` to the progress file.

## Step 7: The tour (about 10 minutes, as a conversation)

Keep it friendly and short. One thing at a time, and wait for them each time.

1. **What changed:** "From now on I remember things between our chats. It's all stored on your Mac."
2. **Try it:** ask them to tell you one real thing about themselves or their work that they would
   like you to know next time. Save it with `remember`. Then say: "Tomorrow, start a new chat and ask
   me what I know about you."
3. **How you'll use it:** you check your memory at the start of a conversation and whenever they
   mention something from before. They can also just say "remember that...", "what do you remember
   about..." or "forget that...".
4. **Forgetting:** show them once. Search for the test memory from Step 6, then forget it with
   `forget`. Explain that forgotten memories are hidden from you, not erased, in case they change
   their mind.
5. **Privacy, one paragraph:** the memories live in a database on this Mac. When you use a memory
   in a chat, that text goes to Claude as part of the conversation, like anything they type. A copy
   of the database is saved on this Mac every night and kept for 14 days.
6. **Cheat sheet:** save `Memory cheat sheet.md` to their Desktop. Keep it to one page: the three
   phrases ("remember that...", "what do you remember about...", "forget that..."), a line saying
   memory works in the Claude Desktop app on this Mac, and "if memory seems broken, ask Claude to
   run the memory self-test".
7. **Desktop Commander:** explain that Desktop Commander lets Claude run anything on this Mac, which
   setup needed. Ask whether they want to keep it or switch it off (Claude Desktop, Settings,
   Extensions). Memory keeps working either way.

Append `setup complete` to the progress file. Done.

---

## If the person asks for the self-test later

Run this and read the PASS and FAIL lines to them in plain words:
```
DATABASE_URL=postgresql://ltm_mcp@127.0.0.1:5432/longterm_memory "$HOME/Library/Application Support/longterm-memory/bin/longterm-memory-mcp" selftest
```

## Not in this version yet

- A page for browsing and editing memories in the web browser.
- A Chrome button that saves web pages into memory.
- Memory on claude.ai, in the phone apps, or on another computer. This version works in Claude
  Desktop on this Mac.

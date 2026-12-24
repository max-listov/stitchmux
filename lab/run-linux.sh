#!/bin/bash
# The way of a person on a clean Linux: a new user who logs in, one opened by `sudo -iu`, root, and a container without systemd.
at() { echo "== $* · $(date +%T)"; }
. /etc/os-release; echo "$PRETTY_NAME, $(id -un), systemd $(systemctl is-system-running)"
W=/srv/lab; sudo mkdir -p $W/1 $W/2; sudo chown -R "$(id -un)" $W
TO=$W/1 KEY=$W/1.pem bun lab/release.ts 2>&1 | tail -1
sed -i 's/"version": "0.111.0"/"version": "0.111.1"/' package.json
TO=$W/2 KEY=$W/2.pem bun lab/release.ts 2>&1 | tail -1
sed -i 's/"version": "0.111.1"/"version": "0.111.0"/' package.json
chmod -R a+rX $W
sudo apt-get update -q > /dev/null 2>&1; sudo apt-get install -y -q tmux openssh-server > /dev/null 2>&1; tmux -V
sudo npm i -g @anthropic-ai/claude-code 2>&1 | tail -1
sudo systemctl start ssh; ssh-keygen -q -t ed25519 -N '' -f $HOME/.ssh/lab
sudo rm -f /etc/skel/.bash_profile # stock Ubuntu has none; this image does
ls -A /etc/skel | tr '\n' ' '; echo
for u in anna boris; do sudo useradd -m -s /bin/bash $u; done
sudo mkdir -p /home/anna/.ssh; sudo cp $HOME/.ssh/lab.pub /home/anna/.ssh/authorized_keys; sudo chown -R anna:anna /home/anna/.ssh; sudo chmod 700 /home/anna/.ssh
anna() { ssh -q -i $HOME/.ssh/lab -o StrictHostKeyChecking=no anna@localhost "bash -c $(printf %q "$1")"; }
boris() { sudo -iu boris bash -c "$1"; }
root() { sudo -i bash -c "$1"; }
quiet() { grep -vE '^[ #=]*$|[0-9]%$'; }
walk() { # <who runs it>
  local on=$1
  at "$on: install.sh"; $on "bash $W/1/install.sh --from $W/1 --pubkey $W/1.pem" 2>&1 | quiet
  at "$on: the second command"; $on "~/.local/bin/stitchmux install lab; echo \"exit \$?\"" | tee /tmp/said; sleep 5
  at "$on: what it said about the name, run in a terminal"
  local line; line=$(grep -A1 "does not find stitchmux" /tmp/said | tail -1 | sed 's/^ *//')
  $on "script -qec 'bash -i' /dev/null" <<< "${line:-echo nothing was said}
command -v stitchmux; exit" 2>&1 | grep -v "^exit" | tail -3
  $on "bash -ic 'command -v stitchmux' 2>/dev/null; bash -lc 'command -v stitchmux'"
  at "$on: doctor"; $on "~/.local/bin/stitchmux doctor" | tail -4
  at "$on: a session"; $on "mkdir -p ~/code/demo; ~/.local/bin/stitchmux new demo ~/code/demo" 2>&1 | cut -c1-200; $on "~/.local/bin/stitchmux list"
  $on "cat /proc/\$(tmux display-message -p -t demo '#{pane_pid}')/cgroup"
  at "$on: a newer version"; $on "bash $W/2/install.sh --from $W/2 --pubkey $W/2.pem" 2>&1 | quiet; $on "~/.local/bin/stitchmux status --brief --json; echo; ~/.local/bin/stitchmux list"
}
quit() {
  local on=$1
  $on "grep -E '\"level\":\"(warn|error)\"' ~/.local/state/stitchmux/stitchmux.log | cut -c1-260 | tail -8"
  at "$on: uninstall"; $on "~/.local/bin/stitchmux stop demo; ~/.local/bin/stitchmux uninstall; echo \"exit \$?\"; ~/.local/bin/stitchmux doctor | tail -1"
}
for on in anna boris root; do at "$on: the environment"; $on "env | grep -E 'XDG|DBUS'"; done
walk anna
at "anna: every login closed, then her systemd stopped and started as at a boot"
id=$(id -u anna); loginctl show-user anna -p Linger -p State; sudo systemctl stop user@$id.service; pgrep -u anna -l; sudo systemctl start user@$id.service; sleep 15
anna "systemctl --user is-enabled stitchmux.service; ~/.local/bin/stitchmux doctor | tail -1; ~/.local/bin/stitchmux list"
quit anna
walk boris; quit boris
walk root; quit root
at "a container without systemd"
docker run --rm -v $W:$W ubuntu:24.04 bash -c "apt-get update -q >/dev/null 2>&1; apt-get install -y -q curl unzip openssl ca-certificates tmux >/dev/null 2>&1; bash $W/1/install.sh --from $W/1 --pubkey $W/1.pem 2>&1 | grep -vE '^[ #=]*$|[0-9]%$'; ~/.local/bin/stitchmux install lab; echo \"exit \$?\"" 2>&1 | grep -v -i "pull"
at end

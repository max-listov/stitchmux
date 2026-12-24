#!/bin/bash
# The way of a person on a clean Linux: a new user who logs in, one opened by `sudo -iu`, root, and a container without systemd.
at() { echo "== $* · $(date +%T)"; }
. /etc/os-release; echo "$PRETTY_NAME, $(id -un), systemd $(systemctl is-system-running)"
W=/srv/lab; sudo mkdir -p $W/1 $W/2; sudo chown -R "$(id -un)" $W
TO=$W/1 KEY=$W/1.pem bun lab/release.ts 2>&1 | tail -1
sed -i 's/"version": "0.111.0"/"version": "0.111.1"/' package.json
TO=$W/2 KEY=$W/2.pem bun lab/release.ts 2>&1 | tail -1
chmod -R a+rX $W
sudo apt-get update -q > /dev/null 2>&1; sudo apt-get install -y -q tmux openssh-server > /dev/null 2>&1; tmux -V
sudo npm i -g @anthropic-ai/claude-code 2>&1 | tail -1
sudo systemctl start ssh; ssh-keygen -q -t ed25519 -N '' -f $HOME/.ssh/lab
for u in anna boris; do sudo useradd -m -s /bin/bash $u; done
sudo mkdir -p /home/anna/.ssh; sudo cp $HOME/.ssh/lab.pub /home/anna/.ssh/authorized_keys; sudo chown -R anna:anna /home/anna/.ssh; sudo chmod 700 /home/anna/.ssh
anna() { ssh -q -i $HOME/.ssh/lab -o StrictHostKeyChecking=no anna@localhost "bash -lc $(printf %q "$1")"; }
boris() { sudo -iu boris bash -lc "$1"; }
root() { sudo -i bash -lc "$1"; }
walk() { # <who runs it>
  local on=$1
  at "$on: install.sh"; $on "bash $W/1/install.sh --from $W/1 --pubkey $W/1.pem" 2>&1 | grep -vE '^[ #=]*$|[0-9]%$'
  at "$on: stitchmux install"; $on "stitchmux install lab; echo \"exit \$?\""; sleep 5
  at "$on: doctor"; $on "stitchmux doctor" | tail -5
  at "$on: a session"; $on "mkdir -p ~/code/demo; stitchmux new demo ~/code/demo" 2>&1 | cut -c1-200; $on "stitchmux list"
  $on "cat /proc/\$(tmux display-message -p -t demo '#{pane_pid}')/cgroup"
  at "$on: a newer version"; $on "bash $W/2/install.sh --from $W/2 --pubkey $W/2.pem" 2>&1 | grep -vE '^[ #=]*$|[0-9]%$'; $on "stitchmux status --brief --json; echo; stitchmux list"
}
quit() {
  local on=$1
  $on "grep -E '\"level\":\"(warn|error)\"' ~/.local/state/stitchmux/stitchmux.log | cut -c1-260 | tail -8"
  at "$on: uninstall"; $on "stitchmux stop demo; stitchmux uninstall; echo \"exit \$?\"; stitchmux doctor | tail -1"
}
walk anna
at "anna: every login closed, then her systemd stopped and started as at a boot"
id=$(id -u anna); loginctl show-user anna -p Linger -p State; sudo systemctl stop user@$id.service; pgrep -u anna -l; sudo systemctl start user@$id.service; sleep 12
anna "systemctl --user is-enabled stitchmux.service; stitchmux doctor | tail -1; stitchmux list"
quit anna
walk boris; quit boris
walk root; quit root
at "a container without systemd"
docker run --rm -v $W:$W ubuntu:24.04 bash -c "apt-get update -q >/dev/null 2>&1; apt-get install -y -q curl unzip openssl ca-certificates tmux >/dev/null 2>&1; bash $W/1/install.sh --from $W/1 --pubkey $W/1.pem 2>&1 | grep -vE '^[ #=]*$|[0-9]%$'; export PATH=\$HOME/.local/bin:\$PATH; stitchmux install lab; echo \"exit \$?\""
at end

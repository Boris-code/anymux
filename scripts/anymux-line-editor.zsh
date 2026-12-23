# Anymux desktop editing for interactive tmux shells.
[[ -o interactive && -n ${TMUX_PANE-} ]] || return 0
(( $+functions[_anymux_line_state] )) && return 0
autoload -Uz add-zle-hook-widget

_anymux_line_end() {
  print -rn -- $'\e]7512;off\e\\'
}

# Report character coordinates only. The client reads the visible cells from
# xterm, so the prompt and POSTDISPLAY suggestions stay outside the selection.
_anymux_line_state() {
  emulate -L zsh
  if [[ $CONTEXT != start || $KEYMAP != (main|emacs|viins) || -n $PREBUFFER ||
        $BUFFER == *[[:cntrl:]]* ]] || (( ${#BUFFER} > 9999 )); then
    _anymux_line_end
    return
  fi
  print -rn -- $'\e]7512;zle;'"$CURSOR;${#BUFFER};${(m)#BUFFER}"$'\e\\'
}

# Fixed-size numeric ranges in ZLE character offsets, never shell source.
_anymux_line_edit() {
  emulate -L zsh
  setopt extendedglob
  local packet='' ch insert=''
  local -i i start end size
  for (( i = 0; i < 13; ++i )); do
    read -rk 1 -t 0.25 ch || return 1
    packet+=$ch
  done
  [[ $CONTEXT == start && $packet == [MDPUR][0-9]## ]] || return 1
  start=10#$packet[2,5]
  end=10#$packet[6,9]
  size=10#$packet[10,13]
  case $packet[1] in
    M) (( start <= ${#BUFFER} )) && CURSOR=$start ;;
    D|P)
      # Consume the complete paste even if the range has gone stale. Applying
      # both halves in this widget makes a replacement one ZLE undo step.
      if [[ $packet[1] == P ]]; then
        local header=$'\e[200~'
        for (( i = 1; i <= 6; ++i )); do
          read -rk 1 -t 0.25 ch && [[ $ch == "$header[i]" ]] || return 1
        done
        zle .bracketed-paste insert || return 1
      fi
      (( size == ${#BUFFER} && start < end && end <= size )) || return 1
      CURSOR=$start
      RBUFFER=${BUFFER[end+1,-1]}
      LBUFFER+=$insert
      ;;
    U) zle .undo ;;
    R) zle .redo ;;
  esac
}

zle -N _anymux_line_edit
bindkey -M emacs $'\e[7512~' _anymux_line_edit
bindkey -M viins $'\e[7512~' _anymux_line_edit
add-zle-hook-widget line-init _anymux_line_state
add-zle-hook-widget line-pre-redraw _anymux_line_state
add-zle-hook-widget line-finish _anymux_line_end

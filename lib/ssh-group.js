const PREFIX = 'ssh-group-';

export function sshGroupSessionName(group) {
  return PREFIX + Buffer.from(group || 'Ungrouped', 'utf8').toString('base64url');
}

export function sshGroupFromSessionName(name) {
  if (!name.startsWith(PREFIX)) return null;
  const encoded = name.slice(PREFIX.length);
  const group = Buffer.from(encoded, 'base64url').toString('utf8');
  if (!group || group.length > 128 || group !== group.trim() || /[\x00-\x1f\x7f]/.test(group)) return null;
  return sshGroupSessionName(group) === name ? group : null;
}

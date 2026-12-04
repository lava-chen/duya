//! Capability evaluation engine and strict `spawn` attenuation validators.

use duya_protocol::{
    BudgetSpec, CapabilityGrant, ChildMountSpec, GrantConstraints, GrantPolicy, GrantSpec,
    KernelError, KernelErrorCode, MountMode, MountSpec, TimestampMs, UsageTotals,
};

use crate::mounts::{normalize_virtual_path, resolve_mount};

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CapabilityDecision {
    Allow { grant_id: String },
    Ask { grant_id: String },
    Deny { reason: String },
}

/// Optional runtime context checked against `GrantConstraints`.
#[derive(Debug, Clone, Default)]
pub struct ConstraintCheckContext<'a> {
    pub virtual_path: Option<&'a str>,
    pub host: Option<&'a str>,
    pub method: Option<&'a str>,
    pub program: Option<&'a str>,
    pub harness_template: Option<&'a str>,
    pub timeout_ms: Option<u64>,
    pub payload_bytes: Option<u64>,
    pub secret_refs: &'a [&'a str],
}

/// Evaluates active grants for `(resource, action)` at `now_ms`.
///
/// Rules:
/// - Ignore revoked (`revoked_at_ms.is_some()`) and expired (`expires_at_ms <= now_ms`) grants.
/// - Higher pattern specificity wins; ties resolve `Deny > Ask > Allow`.
/// - Absent grants default to `Deny`.
/// - Matching `Allow` / `Ask` grants must also satisfy `GrantConstraints`.
pub fn evaluate_capability(
    grants: &[CapabilityGrant],
    resource: &str,
    action: &str,
    ctx: &ConstraintCheckContext<'_>,
    now_ms: TimestampMs,
) -> CapabilityDecision {
    let mut best: Option<(usize, u8, &CapabilityGrant)> = None;

    for grant in grants {
        if grant.revoked_at_ms.is_some() {
            continue;
        }
        if let Some(exp) = grant.expires_at_ms
            && exp <= now_ms
        {
            continue;
        }
        if !action_matches(&grant.actions, action) {
            continue;
        }
        let Some(spec) = pattern_specificity(&grant.resource_pattern, resource) else {
            continue;
        };

        // For Allow/Ask, parameter constraints must pass for the grant to apply.
        // For Deny, a matching deny grant applies unconditionally unless constrained away.
        if grant.policy != GrantPolicy::Deny && !constraints_satisfied(&grant.constraints, ctx) {
            continue;
        }

        let policy_rank = policy_precedence(grant.policy);
        let replace = match best {
            None => true,
            Some((best_spec, best_rank, _)) => {
                spec > best_spec || (spec == best_spec && policy_rank > best_rank)
            }
        };
        if replace {
            best = Some((spec, policy_rank, grant));
        }
    }

    match best {
        None => CapabilityDecision::Deny {
            reason: format!("no matching active grant for {resource}:{action}"),
        },
        Some((_, _, g)) => match g.policy {
            GrantPolicy::Allow => CapabilityDecision::Allow {
                grant_id: g.grant_id.clone(),
            },
            GrantPolicy::Ask => CapabilityDecision::Ask {
                grant_id: g.grant_id.clone(),
            },
            GrantPolicy::Deny => CapabilityDecision::Deny {
                reason: format!("explicitly denied by grant {}", g.grant_id),
            },
        },
    }
}

/// Resolves Plan 9-style virtual `ChildMountSpec` entries strictly within the parent's `MountSpec`s.
/// Guarantees the child cannot escape parent host directories or widen `ReadOnly` to `ReadWrite`.
pub fn validate_child_mounts(
    parent_mounts: &[MountSpec],
    child_specs: &[ChildMountSpec],
) -> Result<Vec<MountSpec>, KernelError> {
    let mut resolved = Vec::with_capacity(child_specs.len());
    for spec in child_specs {
        let child_vpath = normalize_virtual_path(&spec.virtual_path)?;
        let require_write = spec.mode == MountMode::ReadWrite;
        let (parent_mount, rel) =
            resolve_mount(parent_mounts, &spec.from_parent_path, require_write)?;

        let host_path = if rel.is_empty() {
            parent_mount.host_path.clone()
        } else {
            format!(
                "{}/{}",
                parent_mount.host_path.trim_end_matches('/'),
                rel
            )
        };

        resolved.push(MountSpec {
            virtual_path: child_vpath,
            host_path,
            mode: spec.mode,
        });
    }
    Ok(resolved)
}

/// Validates that every requested child grant is strictly attenuated by an active parent grant.
pub fn validate_child_grants(
    parent_grants: &[CapabilityGrant],
    child_grants: &[GrantSpec],
    now_ms: TimestampMs,
) -> Result<(), KernelError> {
    for child in child_grants {
        if child.policy == GrantPolicy::Deny {
            continue;
        }
        let covered = parent_grants.iter().any(|parent| {
            if parent.revoked_at_ms.is_some() {
                return false;
            }
            if let Some(exp) = parent.expires_at_ms
                && exp <= now_ms
            {
                return false;
            }
            // Policy cannot widen: parent Allow covers Allow|Ask; parent Ask covers Ask only.
            let policy_ok = matches!(
                (parent.policy, child.policy),
                (GrantPolicy::Allow, GrantPolicy::Allow | GrantPolicy::Ask)
                    | (GrantPolicy::Ask, GrantPolicy::Ask)
            );
            if !policy_ok {
                return false;
            }
            // Resource pattern must be covered by parent pattern.
            if !pattern_covers(&parent.resource_pattern, &child.resource_pattern) {
                return false;
            }
            // Actions must be subset.
            if !child
                .actions
                .iter()
                .all(|a| action_matches(&parent.actions, a))
            {
                return false;
            }
            // Expiry cannot outlive parent expiry.
            if let Some(p_exp) = parent.expires_at_ms {
                match child.expires_at_ms {
                    Some(c_exp) if c_exp <= p_exp => {}
                    _ => return false,
                }
            }
            // Constraints must be equal or narrower.
            let rank = pattern_rank(&parent.resource_pattern);
            constraints_attenuated(&parent.constraints, &child.constraints)
                && !parent_grants.iter().any(|restriction| {
                    restriction.revoked_at_ms.is_none()
                        && restriction
                            .expires_at_ms
                            .is_none_or(|expiry| expiry > now_ms)
                        && policy_precedence(restriction.policy) > policy_precedence(child.policy)
                        && pattern_rank(&restriction.resource_pattern) >= rank
                        && (pattern_covers(&restriction.resource_pattern, &child.resource_pattern)
                            || pattern_covers(
                                &child.resource_pattern,
                                &restriction.resource_pattern,
                            ))
                        && child.actions.iter().any(|action| {
                            action == "*" || action_matches(&restriction.actions, action)
                        })
                })
        });

        if !covered {
            return Err(KernelError::new(
                KernelErrorCode::CapabilityDenied,
                format!(
                    "child grant for '{}' exceeds parent authority",
                    child.resource_pattern
                ),
            ));
        }
    }
    Ok(())
}

/// Global safety cap on recursive actor spawn depth when no explicit `max_spawn_depth` is set.
pub const DEFAULT_MAX_SPAWN_DEPTH: u32 = 16;

/// Validates that a child's budget and spawn depth do not exceed the parent's remaining authority.
/// Returns the normalized child `BudgetSpec` (with strictly decremented `max_spawn_depth`).
pub fn validate_child_budget(
    parent_budget: &BudgetSpec,
    parent_usage: &UsageTotals,
    parent_reserved: &UsageTotals,
    child_budget: &BudgetSpec,
) -> Result<(), KernelError> {
    let used = parent_usage.saturating_add(parent_reserved);
    check_budget_cap(
        "max_input_tokens",
        parent_budget.max_input_tokens,
        used.input_tokens,
        child_budget.max_input_tokens,
    )?;
    check_budget_cap(
        "max_output_tokens",
        parent_budget.max_output_tokens,
        used.output_tokens,
        child_budget.max_output_tokens,
    )?;
    check_budget_cap(
        "max_cost_micros_usd",
        parent_budget.max_cost_micros_usd,
        used.cost_micros_usd,
        child_budget.max_cost_micros_usd,
    )?;
    check_budget_cap(
        "max_invocations",
        parent_budget.max_invocations,
        used.invocations,
        child_budget.max_invocations,
    )?;
    check_budget_cap(
        "max_read_bytes",
        parent_budget.max_read_bytes,
        used.read_bytes,
        child_budget.max_read_bytes,
    )?;
    if let Some(p_depth) = parent_budget.max_spawn_depth {
        if p_depth == 0 {
            return Err(KernelError::new(
                KernelErrorCode::CapabilityDenied,
                "parent actor max_spawn_depth is 0; cannot spawn child actors",
            ));
        }
        let max_child_depth = p_depth - 1;
        match child_budget.max_spawn_depth {
            Some(c_depth) if c_depth <= max_child_depth => {}
            _ => {
                return Err(KernelError::new(
                    KernelErrorCode::CapabilityDenied,
                    format!(
                        "child budget 'max_spawn_depth' exceeds parent remaining depth ({max_child_depth})"
                    ),
                ));
            }
        }
    }
    Ok(())
}

/// Validates and computes the effective `max_spawn_depth` for a child actor given
/// the parent's current ancestor depth and requested budget.
pub fn attenuate_spawn_depth(
    parent_depth: u32,
    parent_max_depth: Option<u32>,
    requested_child_depth: Option<u32>,
) -> Result<Option<u32>, KernelError> {
    if parent_depth >= DEFAULT_MAX_SPAWN_DEPTH {
        return Err(KernelError::new(
            KernelErrorCode::CapabilityDenied,
            format!("actor spawn depth exceeds global maximum ({DEFAULT_MAX_SPAWN_DEPTH})"),
        ));
    }
    match parent_max_depth {
        Some(0) => Err(KernelError::new(
            KernelErrorCode::CapabilityDenied,
            "parent actor max_spawn_depth is 0; cannot spawn child actors",
        )),
        Some(p_max) => {
            let allowed = p_max - 1;
            match requested_child_depth {
                None => Ok(Some(allowed)),
                Some(req) if req <= allowed => Ok(Some(req)),
                Some(req) => Err(KernelError::new(
                    KernelErrorCode::CapabilityDenied,
                    format!("child max_spawn_depth ({req}) exceeds parent remaining depth ({allowed})"),
                )),
            }
        }
        None => {
            let global_remaining = DEFAULT_MAX_SPAWN_DEPTH - parent_depth - 1;
            match requested_child_depth {
                None => Ok(None),
                Some(req) if req <= global_remaining => Ok(Some(req)),
                Some(req) => Err(KernelError::new(
                    KernelErrorCode::CapabilityDenied,
                    format!(
                        "child max_spawn_depth ({req}) exceeds global remaining depth ({global_remaining})"
                    ),
                )),
            }
        }
    }
}

fn check_budget_cap(
    field: &str,
    parent_max: Option<u64>,
    parent_used: u64,
    child_max: Option<u64>,
) -> Result<(), KernelError> {
    if let Some(p_max) = parent_max {
        let remaining = p_max.saturating_sub(parent_used);
        match child_max {
            Some(c_max) if c_max <= remaining => Ok(()),
            _ => Err(KernelError::new(
                KernelErrorCode::CapabilityDenied,
                format!("child budget '{field}' exceeds parent remaining cap ({remaining})"),
            )),
        }
    } else {
        Ok(())
    }
}

fn policy_precedence(p: GrantPolicy) -> u8 {
    match p {
        GrantPolicy::Allow => 1,
        GrantPolicy::Ask => 2,
        GrantPolicy::Deny => 3,
    }
}

fn action_matches(allowed: &[String], action: &str) -> bool {
    allowed.iter().any(|a| a == "*" || a == action)
}

/// Returns specificity score if `pattern` matches `resource`:
/// - Exact match: `pattern.len() * 2 + 2`
/// - Trailing `/*` prefix match: `prefix.len() * 2 + 1`
/// - Global `"*"` match: `0`
fn pattern_specificity(pattern: &str, resource: &str) -> Option<usize> {
    if pattern == "*" {
        return Some(0);
    }
    if pattern == resource {
        return Some(pattern.len() * 2 + 2);
    }
    if let Some(prefix) = pattern.strip_suffix("/*") {
        if resource == prefix
            || resource
                .strip_prefix(prefix)
                .is_some_and(|rest| rest.starts_with('/'))
        {
            return Some(prefix.len() * 2 + 1);
        }
    }
    None
}

fn pattern_rank(pattern: &str) -> usize {
    if pattern == "*" {
        0
    } else if let Some(prefix) = pattern.strip_suffix("/*") {
        prefix.len() * 2 + 1
    } else {
        pattern.len() * 2 + 2
    }
}

fn pattern_covers(parent_pattern: &str, child_pattern: &str) -> bool {
    if parent_pattern == "*" || parent_pattern == child_pattern {
        return true;
    }
    if child_pattern == "*" || (child_pattern.ends_with("/*") && !parent_pattern.ends_with("/*")) {
        return false;
    }
    let child_base = child_pattern.strip_suffix("/*").unwrap_or(child_pattern);
    pattern_specificity(parent_pattern, child_base).is_some()
}

fn constraints_satisfied(c: &GrantConstraints, ctx: &ConstraintCheckContext<'_>) -> bool {
    if let (Some(prefixes), Some(vpath)) = (&c.path_prefixes, ctx.virtual_path) {
        let Ok(norm) = normalize_virtual_path(vpath) else {
            return false;
        };
        if !prefixes.iter().any(|p| {
            normalize_virtual_path(p).is_ok_and(|pn| {
                norm == pn
                    || pn == "/"
                    || norm
                        .strip_prefix(&pn)
                        .is_some_and(|r| r.starts_with('/'))
            })
        }) {
            return false;
        }
    }
    if let (Some(hosts), Some(host)) = (&c.allowed_hosts, ctx.host)
        && !hosts.iter().any(|h| host_matches(h, host))
    {
        return false;
    }
    if let (Some(methods), Some(method)) = (&c.allowed_methods, ctx.method)
        && !methods.iter().any(|m| m.eq_ignore_ascii_case(method))
    {
        return false;
    }
    if let (Some(programs), Some(prog)) = (&c.allowed_programs, ctx.program)
        && !programs.iter().any(|p| p == prog)
    {
        return false;
    }
    if let (Some(harnesses), Some(tmpl)) = (&c.allowed_harnesses, ctx.harness_template)
        && !harnesses.iter().any(|h| h == tmpl)
    {
        return false;
    }
    if let (Some(max_t), Some(t)) = (c.max_timeout_ms, ctx.timeout_ms)
        && t > max_t
    {
        return false;
    }
    if let (Some(max_b), Some(b)) = (c.max_bytes, ctx.payload_bytes)
        && b > max_b
    {
        return false;
    }
    if !ctx.secret_refs.is_empty() {
        let Some(allowed) = &c.allowed_secrets else {
            return false;
        };
        if !ctx
            .secret_refs
            .iter()
            .all(|s| allowed.iter().any(|a| a == s))
        {
            return false;
        }
    }
    true
}

fn host_matches(pattern: &str, host: &str) -> bool {
    if pattern == host {
        return true;
    }
    if let Some(suffix) = pattern.strip_prefix("*.") {
        return host.ends_with(suffix)
            && host.len() > suffix.len()
            && host.as_bytes()[host.len() - suffix.len() - 1] == b'.';
    }
    false
}

fn constraints_attenuated(parent: &GrantConstraints, child: &GrantConstraints) -> bool {
    subset_opt_vec(&parent.path_prefixes, &child.path_prefixes)
        && subset_opt_vec(&parent.allowed_hosts, &child.allowed_hosts)
        && subset_opt_vec(&parent.allowed_methods, &child.allowed_methods)
        && subset_opt_vec(&parent.allowed_programs, &child.allowed_programs)
        && subset_opt_vec(&parent.allowed_harnesses, &child.allowed_harnesses)
        && subset_opt_vec(&parent.allowed_secrets, &child.allowed_secrets)
        && cap_attenuated(parent.max_timeout_ms, child.max_timeout_ms)
        && cap_attenuated(parent.max_bytes, child.max_bytes)
}

fn subset_opt_vec(parent: &Option<Vec<String>>, child: &Option<Vec<String>>) -> bool {
    match (parent, child) {
        (None, _) => true,
        (Some(_), None) => false,
        (Some(p), Some(c)) => c.iter().all(|item| p.contains(item)),
    }
}

fn cap_attenuated(parent: Option<u64>, child: Option<u64>) -> bool {
    match (parent, child) {
        (None, _) => true,
        (Some(_), None) => false,
        (Some(p), Some(c)) => c <= p,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn mk_grant(id: &str, pattern: &str, actions: &[&str], policy: GrantPolicy) -> CapabilityGrant {
        CapabilityGrant {
            grant_id: id.into(),
            actor_id: "a1".into(),
            resource_pattern: pattern.into(),
            actions: actions.iter().map(|s| (*s).into()).collect(),
            policy,
            constraints: GrantConstraints::default(),
            expires_at_ms: None,
            revoked_at_ms: None,
            created_at_ms: 0,
        }
    }

    #[test]
    fn specificity_and_deny_override_work() {
        let grants = vec![
            mk_grant("g1", "/ext/*", &["*"], GrantPolicy::Allow),
            mk_grant("g2", "/ext/mcp/*", &["*"], GrantPolicy::Ask),
            mk_grant("g3", "/ext/mcp/danger", &["*"], GrantPolicy::Deny),
        ];
        assert_eq!(
            evaluate_capability(&grants, "/ext/other", "run", &Default::default(), 100),
            CapabilityDecision::Allow {
                grant_id: "g1".into()
            }
        );
        assert_eq!(
            evaluate_capability(&grants, "/ext/mcp/github", "call", &Default::default(), 100),
            CapabilityDecision::Ask {
                grant_id: "g2".into()
            }
        );
        assert!(matches!(
            evaluate_capability(&grants, "/ext/mcp/danger", "call", &Default::default(), 100),
            CapabilityDecision::Deny { .. }
        ));
    }

    #[test]
    fn spawn_attenuation_blocks_mount_and_policy_widening() {
        let parent_mounts = vec![MountSpec {
            virtual_path: "/workspace".into(),
            host_path: "/repo".into(),
            mode: MountMode::ReadOnly,
        }];
        let widening = vec![ChildMountSpec {
            virtual_path: "/sub".into(),
            from_parent_path: "/workspace/src".into(),
            mode: MountMode::ReadWrite,
        }];
        assert_eq!(
            validate_child_mounts(&parent_mounts, &widening)
                .unwrap_err()
                .code,
            KernelErrorCode::CapabilityDenied
        );

        let ro_sub = vec![ChildMountSpec {
            virtual_path: "/sub".into(),
            from_parent_path: "/workspace/src".into(),
            mode: MountMode::ReadOnly,
        }];
        let resolved = validate_child_mounts(&parent_mounts, &ro_sub).unwrap();
        assert_eq!(resolved[0].host_path, "/repo/src");

        let parent_grants = vec![mk_grant("g1", "/fs", &["read"], GrantPolicy::Ask)];
        let child_wider = vec![GrantSpec {
            resource_pattern: "/fs".into(),
            actions: vec!["read".into()],
            policy: GrantPolicy::Allow,
            constraints: GrantConstraints::default(),
            expires_at_ms: None,
        }];
        assert_eq!(
            validate_child_grants(&parent_grants, &child_wider, 100)
                .unwrap_err()
                .code,
            KernelErrorCode::CapabilityDenied
        );
    }

    #[test]
    fn spawn_attenuation_blocks_budget_and_depth_escalation() {
        let parent_budget = BudgetSpec {
            max_input_tokens: Some(1000),
            max_output_tokens: Some(500),
            max_cost_micros_usd: Some(10_000),
            max_invocations: Some(10),
            max_read_bytes: Some(4096),
            max_spawn_depth: Some(2),
            ..Default::default()
        };
        let parent_usage = UsageTotals {
            input_tokens: 600,
            output_tokens: 0,
            cost_micros_usd: 0,
            invocations: 4,
            read_bytes: 0,
        };
        let parent_reserved = UsageTotals {
            input_tokens: 100,
            ..Default::default()
        };

        // Remaining input tokens = 300; requesting 400 must fail.
        let over_budget = BudgetSpec {
            max_input_tokens: Some(400),
            max_output_tokens: Some(100),
            max_cost_micros_usd: Some(1000),
            max_invocations: Some(2),
            max_read_bytes: Some(1024),
            max_spawn_depth: Some(1),
            ..Default::default()
        };
        assert_eq!(
            validate_child_budget(&parent_budget, &parent_usage, &parent_reserved, &over_budget)
                .unwrap_err()
                .code,
            KernelErrorCode::CapabilityDenied
        );

        // Depth widening (child=2 when parent=2 -> allowed <= 1) must fail.
        let over_depth = BudgetSpec {
            max_input_tokens: Some(200),
            max_output_tokens: Some(100),
            max_cost_micros_usd: Some(1000),
            max_invocations: Some(2),
            max_read_bytes: Some(1024),
            max_spawn_depth: Some(2),
            ..Default::default()
        };
        assert_eq!(
            validate_child_budget(&parent_budget, &parent_usage, &parent_reserved, &over_depth)
                .unwrap_err()
                .code,
            KernelErrorCode::CapabilityDenied
        );

        // Parent max_spawn_depth = 0 cannot spawn at all.
        assert_eq!(
            attenuate_spawn_depth(0, Some(0), None).unwrap_err().code,
            KernelErrorCode::CapabilityDenied
        );
        // Valid attenuation decrements remaining depth automatically.
        assert_eq!(attenuate_spawn_depth(0, Some(2), None).unwrap(), Some(1));
        assert_eq!(attenuate_spawn_depth(0, Some(2), Some(0)).unwrap(), Some(0));
        // Exceeding global cap must fail.
        assert_eq!(
            attenuate_spawn_depth(DEFAULT_MAX_SPAWN_DEPTH, None, None)
                .unwrap_err()
                .code,
            KernelErrorCode::CapabilityDenied
        );
    }
}

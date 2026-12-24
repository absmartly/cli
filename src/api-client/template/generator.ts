export interface GeneratorContext {
  applications: Array<{ name: string }>;
  unitTypes: Array<{ name: string }>;
  metrics: Array<{ name: string }>;
}

export interface GeneratorOptions {
  name?: string;
  type?: string;
}

export function generateTemplate(context: GeneratorContext, opts: GeneratorOptions = {}): string {
  const { applications, unitTypes, metrics } = context;
  const name = opts.name || 'my_experiment';
  const experimentType = opts.type || 'test';

  const parts: string[] = [];

  parts.push('# Experiment Template\n');
  parts.push('Edit the values below and run:\n');
  parts.push('```bash\n');
  parts.push('abs experiments create --from-file experiment.md\n');
  parts.push('```\n\n');
  parts.push('---\n\n');
  parts.push('## Basic Info\n\n');
  parts.push(`name: ${name}\n`);
  parts.push(`display_name: ${name.replace(/_/g, ' ')}\n`);
  parts.push(`type: ${experimentType}\n`);
  parts.push('state: created\n\n');
  parts.push('## Runtime\n\n');
  const endDate = new Date(Date.now() + 28 * 24 * 60 * 60 * 1000);
  parts.push(`end_date: ${endDate.toISOString().replace(/\.\d{3}Z$/, '')}\n`);
  parts.push('duration_days: 28\n');
  parts.push('timezone: Europe/Lisbon\n\n');
  parts.push('## Traffic\n\n');
  parts.push(
    experimentType === 'holdout'
      ? 'holdout_type: full\nholdout_percentage: 5\n'
      : 'percentages: 50/50\n'
  );
  parts.push('percentage_of_traffic: 100\n\n');
  parts.push('## Unit & Application\n\n');

  const firstUnit = unitTypes[0];
  if (firstUnit) {
    parts.push(`unit_type: ${firstUnit.name}\n`);
    parts.push(`<!-- Available: ${unitTypes.map((u) => u.name).join(', ')} -->\n`);
  } else {
    parts.push('unit_type: user_id\n');
  }

  const firstApp = applications[0];
  if (firstApp) {
    parts.push(`application: ${firstApp.name}\n`);
    parts.push(`<!-- Available: ${applications.map((a) => a.name).join(', ')} -->\n`);
  } else {
    parts.push('application: www\n');
  }

  parts.push('\n## Metrics\n\n');

  const firstMetric = metrics[0];
  if (firstMetric) {
    parts.push(`primary_metric: ${firstMetric.name}\n`);
    const metricNames = metrics.slice(0, 5).map((m) => m.name);
    const suffix = metrics.length > 5 ? ', ...' : '';
    parts.push(`<!-- Available: ${metricNames.join(', ')}${suffix} -->\n\n`);
  }

  parts.push('secondary_metrics:\n  - metric_name_1\n  - metric_name_2\n\n');
  parts.push('guardrail_metrics:\n  - guardrail_metric_1\n\n');
  parts.push(
    '<!-- Fully sequential: analysis_type: fully_sequential; fully_sequential_max_duration_interval: 8w; secondary_metric_analysis_type: fixed_horizon -->\n'
  );
  parts.push(
    '<!-- Switchback: randomization_type: switchback; switchback_cluster: Store; switchback_cluster_values: [store-01]; switchback_period: 6h; switchback_duration: 144h; switchback_burn_in: 30m -->\n'
  );
  parts.push(
    '<!-- Optional switchback settings: switchback_burn_out: 0m; switchback_carryover: 30m; switchback_estimand: event_weighted -->\n'
  );
  parts.push(
    '<!-- Holdout: type: holdout; holdout_type: full; holdout_percentage: 5; holdout_duration_months: 6; holdout_restart_automatically: false; holdout_inclusion: opt_out -->\n'
  );
  parts.push(
    '<!-- For historical import, append a ## Timeline section with dated entries (see README). -->\n\n'
  );
  parts.push('## Variants\n\n');
  parts.push('### variant_0\n\n');
  parts.push(`name: ${experimentType === 'holdout' ? 'held_out' : 'control'}\n`);
  parts.push('config: {"description": "Original version"}\n\n');
  parts.push('---\n\n');
  parts.push('### variant_1\n\n');
  parts.push(`name: ${experimentType === 'holdout' ? 'normal' : 'treatment'}\n`);
  parts.push('config: {"description": "New version"}\n\n');
  parts.push('---\n\n');
  parts.push('## Description\n\n');
  parts.push('**Hypothesis:**\n');
  parts.push('We believe that changing X will result in improved Y.\n\n');
  parts.push('**Expected Impact:**\n');
  parts.push('- Increase conversion by 10%\n');
  parts.push('- Improve engagement by 15%\n\n');
  parts.push('**Success Criteria:**\n');
  parts.push('- Primary metric shows statistically significant improvement\n');
  parts.push('- No negative impact on guardrail metrics\n');

  return parts.join('');
}

/** The drivers that every daemon has, in the order in which Docker lists them. */
export const LOG_DRIVERS = ['awslogs', 'fluentd', 'gcplogs', 'gelf', 'journald', 'json-file', 'local', 'splunk', 'syslog'] as const;
export const NETWORK_DRIVERS = ['bridge', 'host', 'null', 'overlay'] as const;

# What the dashboard reads

This file lists what the dashboard reads of the validator, with each exact field. On this branch the validator's event publishers in `solana-core` make these reads and send them as events, and the dashboard reads the events. The events the dashboard needs from agave's event system are listed in [bola-sol/agave-dashboard-events](https://github.com/bola-sol/agave-dashboard-events). An event that replaces a datapoint needs the fields given here.

## Metrics datapoints

The validator reports on itself with `solana_metrics` datapoints. The validator's metrics forwarder in `solana-core` observes every point, the metric streams carry the rows below, and the dashboard matches each point by name and field name. It ignores all other fields. If the validator stops sending a point, the figures that use it stop without an error.

### Per slot

Each of these points carries a slot and describes one block.

| Point | Fields read | Feeds |
| --- | --- | --- |
| `replay-slot-stats` | `slot`, `fetch_entries_time`, `confirmation_without_replay_us` or `confirmation_time_us`, `bank_complete_time_us`, `entry_poh_verification_time`, `entry_transaction_verification_time`, `task_submission_us` or `replay_time`, `execute_us`, `execute_details_execute_inner_us`, `execute_details_serialize_us`, `execute_details_deserialize_us`, `execute_details_create_executor_load_elf_us`, `execute_details_create_executor_verify_code_us`, `execute_details_create_executor_jit_compile_us`, `load_us`, `store_us`, `program_cache_us`, `validate_transactions_us`, `validate_fees_us`, `filter_executable_us`, `collect_balances_us`, `collect_logs_us`, `update_stakes_cache_us`, `update_transaction_statuses`, `check_block_limits_us`, `total_transactions` | Replay card: time per slot, and its verify and execute breakdowns. The replay step of the schedule page's slot timeline. When replay finished a block, as the point arrives: the replay stage of Block life. On this branch replay publishes these fields itself as `replay.slot_stats`, beside the datapoint, so they arrive whatever the log level. |
| `shred_insert_is_full` | `slot`, `last_index`, `num_repaired`, `num_recovered`, `total_time_ms` | Shreds, repaired shreds and shreds recovered from erasure coding per slot. The first shred to full block span on the slot timeline. The last shred, and the point's own time as when the block became full here, for the time from the leader to finalization here. With the first shred time, when each block filled here: a slot's duration is from the last earlier block to fill to this one filling, so it lines up with the slot's own work, and the Cluster page's Slot Time. The minute's mean slot time stays on first shreds, which gives the same mean without needing a block to fill. Block life's first shred, block full and repaired and recovered shares. |
| `retransmit-stage-slot-stats` | `num_shreds_received_root`, `num_shreds_received_1st_layer`, `num_shreds_received_2nd_layer`, `num_shreds_received_3rd_layer` | Host network card: shreds by turbine layer, over five minutes |
| `cost_tracker_stats` | tag `is_leader`; `bank_slot`, `block_cost`, `costliest_account`, `costliest_account_cost`, `number_of_accounts`, `number_of_contended_accounts`, `allocated_accounts_data_size`, `inflight_transaction_count` | Slot details for our blocks: compute used, and the costliest account. The dashboard drops points without the leader tag. |
| `banking_stage_scheduler_slot_counts` | tag `id`; `slot`, `num_received`, `num_dropped_on_receive`, `num_dropped_on_check_work_queue_full`, `num_dropped_on_parsing_and_sanitization`, `num_dropped_on_validate_locks`, `num_dropped_on_receive_compute_budget`, `num_dropped_on_receive_age`, `num_dropped_on_receive_already_processed`, `num_dropped_on_receive_fee_payer`, `num_dropped_on_filter_key`, `num_dropped_on_nonce_dedup`, `num_buffered`, `num_dropped_on_capacity`, `num_evicted_on_nonce_dedup`, `num_dropped_on_clear`, `num_dropped_on_clean`, `num_scheduled`, `num_unschedulable_conflicts`, `num_unschedulable_threads`, `num_finished`, `num_retryable` | Slot details: the scheduler waterfall for our leader slots. The `id` tag separates our scheduler from BAM's. The two count `num_received` in different units. |
| `bundle_stage-stats` (jito only) | `slot`, `num_sanitized_ok`, `execution_results_ok` | Bundles sanitised and landed per produced block |
| `banking_stage_worker_timing` | tag `id`; `cost_model_us`, `load_execute_us`, `load_execute_us_max`, `freeze_lock_us`, `record_us`, `commit_us`, `find_and_send_votes_us` | Slot details: execution time of a produced block, summed over its reports. Inside a turn the boundary is 10 ms after our next block's first shred, so each report counts once; a turn's last block runs to 40 ms past its last shred |
| `banking_stage-leader_slot_vote_execute_and_commit_timings` | `slot`, `load_execute_us`, `freeze_lock_us`, `record_us`, `commit_us`, `find_and_send_votes_us` | The vote worker's part of that execution time |
| `slot-metrics` | `slot`, `slot_delay_us`, `replay_is_behind_us`, `leader_handover_fast`, `leader_handover_sad` | Under alpenglow, the start of our block on Slot details: from trying to start the slot to its bank existing. Reported once per slot with the wait for the parent's replay apart, so the drawer splits waiting for the parent from opening the bank. |
| `leader-slot-start-to-cleared-elapsed-ms` | `slot`, `elapsed` | Our block's "building": the bank open, from set to cleared, in milliseconds |
| `broadcast-transmit-shreds-stats` | `slot`, `end_to_end_elapsed` | Our block's broadcast time: the slot's first entries reaching broadcast to its last shred sent. Under tower that is most of the slot; under alpenglow broadcast receives the entries at the end, so it is about the shredding time. Its clock does not start with the bank's, so it is shown on its own. The interrupted variant has no end-to-end figure and is not read. |
| `broadcast-process-shreds-stats` | `slot`, `shredding_time` | Our block's shredding time |
| `banking_stage_scheduler_slot_timing` | `slot`, `receive_time_us`, `schedule_time_us`; only the stock scheduler's, by the `id` tag | Our block's scheduler receiving and scheduling time |
| `event_handler_slot_tracking` | `slot`, `first_shred`, `parent_ready`, `vote_notarize`, `vote_skip`, `finalized`, `is_fast_finalization` | Under alpenglow: when our vote for a slot went out, on the list of unrewarded votes. How many slots each path finalized, per epoch, on the certificate formation; the flag turns fast if a fast certificate forms after the second round finalized the slot, which the pool's pruning makes rare. With `shred_insert_is_full`: the slot strip's time from the leader to finalization here, the Gossip page's time to vote, and Block life's vote and finalization stages. Votor reports the first shred only for the first slot of a leader window. |

### Per second

These points are running counters. The dashboard subtracts the previous reading each second.

| Point | Fields read | Feeds |
| --- | --- | --- |
| `shred_fetch_receiver`, `shred_fetch_repair_receiver` | `packets_count` | "Repaired" in the verdict line. The turbine row of the socket ingest card. |
| `retransmit-stage` | tag `is_xdp`; `num_shreds_dropped_xdp_full` | Host network card: shreds dropped because the XDP channel was full |
| `gossip_receiver`, `tpu_vote_receiver` | `packets_count` | Packets delivered on the gossip and vote rows of the socket ingest card |
| `votor_datagram_server` | `datagrams_received` | Under alpenglow: votes delivered on the votor row of the socket ingest card |
| `Gossip`, `Repair` (the streamer senders) | `streamer-send-bytes_total`, `streamer-send-sample_duration_ms` | Host network card: bytes the gossip and repair senders sent |
| `banking_stage_worker_counts`, `banking_stage_worker_error_metrics` | `transactions_attempted_processing_count`, `cost_model_throttled_transactions_count`, `retryable_transaction_count`, `retryable_expired_bank_count`, `processed_transactions_count`, `processed_with_successful_result_count`, `too_many_account_locks`, `account_not_found`, `insufficient_funds`, `invalid_account_for_fee`, `blockhash_not_found`, `blockhash_too_old`, `already_processed`, `invalid_compute_budget`, `max_loaded_accounts_data_size_exceeded`, `invalid_program_for_execution`, `program_execution_temporarily_restricted` | TPU path card: the executed section, summed over the epoch |
| `tpu-verifier` | `total_packets`, `total_dedup`, `total_dropped_below_priority_floor`, `total_valid_packets`, `eviction_drops` | TPU path card: the verify section, summed over the epoch |
| `quic_streamer_tpu`, `quic_streamer_tpu_forwards`, `quic_streamer_tpu_vote` | `total_incoming_connection_attempts`, `connection_rate_limited_across_all`, `connection_rate_limited_per_ipaddr`, `refused_connections_too_many_open_connections`, `connection_setup_timeout`, `connection_setup_error`, `new_connections`, `connection_add_failed`, `connection_add_failed_staked_node`, `connection_add_failed_unstaked_node`, `connection_add_failed_banned`, `connection_added_from_staked_peer`, `connection_added_from_unstaked_peer`, `new_streams`, `throttled_staked_streams`, `throttled_unstaked_streams`, `stream_read_timeouts`, `stream_read_errors`, `invalid_stream_size`, `packets_sent_to_consumer`, `total_handle_chunk_to_packet_send_full_err`, `total_handle_chunk_to_packet_send_disconnected_err`, `open_connections`, `active_streams` | TPU path card: one section per QUIC port. Connection attempts are a running total. Open connections and active streams are levels. |
| `bundle_stage-loop_stats` (jito only) | `num_bundles_received`, `num_packets_received` | TPU path card: the bundles line |
| `accounts_db_store_timings` | `read_only_accounts_cache_data_size`, `read_only_accounts_cache_entries`, `read_only_accounts_cache_hits`, `read_only_accounts_cache_misses`, `read_only_accounts_cache_evicts` | Caches and storage card: the read cache's size and hit rate. The read cache's size also feeds the validator's memory split on the host card. |
| `accounts_db_load_accounts`, `accounts_db-stores`, `accounts_db-flush_accounts_cache` | `num_loaded_from_write_cache`, `num_loaded_from_read_cache`, `num_loaded_from_index_storage`, `num_accounts_stored`, `account_bytes_stored`; `total_bytes`, `total_alive_bytes`, `total_count` | Caches and storage card: where reads were answered from, what was flushed and the storage size; How full's accounts parts, live and fragmented |
| `loaded-programs-cache-stats` | `hits`, `misses`, `evictions`, `reloads`, `insertions`, `lost_insertions`, `replace_entry`, `one_hit_wonders`, `prunes_orphan`, `prunes_environment`, `water_level` | Caches and storage card: the program cache. The water level resets with each bank, so the card shows its peak. |

### Sizes, every ten seconds

These points are levels. The dashboard keeps the latest of each. The write cache reports with each frozen bank.

| Point | Fields read | Feeds |
| --- | --- | --- |
| `accounts_index` | `estimate_mem_bytes` | Host card: the accounts index in the validator's memory split, marked as agave's estimate |
| `accounts_cache_size` | `total_footprint` | Host card: the write cache in the validator's memory split |
| `blockstore_rocksdb_cfs` | tag `cf_name`; `size_all_mem_tables`, `block_cache_usage`, `estimate_table_readers_mem`; `total_sst_files_size` | Host card: the blockstore in the validator's memory split, the latest of each column family summed; How full's ledger parts, the column families grouped into shreds, transaction history and block metadata |

### Gossip, every two seconds

Gossip sends these points itself and clears each counter when it sends it. The dashboard adds them up. The Gossip page shows rates over ten seconds, and shows when the points stop.

| Point | Fields read | Feeds |
| --- | --- | --- |
| `cluster_info_stats` | `table_size`, `num_pubkeys`, `num_nodes`, `num_nodes_staked` | Gossip table card. These four are levels. The dashboard also counts the points, to see if gossip still reports. |
| `cluster_info_stats2` | `purge_count`, `handle_batch_push_messages_time`, `handle_batch_pull_requests_time`, `handle_batch_pull_responses_time`, `handle_batch_ping_messages_time`, `handle_batch_pong_messages_time`, `handle_batch_prune_messages_time`, `process_gossip_packets_time`, `verify_gossip_packets_time`, `gossip_packets_dropped_count`, `num_redundant_pull_responses` | Entries expired, where gossip spends its time, packets dropped on receive, and redundant pull responses |
| `cluster_info_stats3` | `gossip_transmit_packets_dropped_count`, `gossip_pull_request_no_budget`, `pull_request_scan_budget_exhausted`, `pull_request_ping_pong_check_failed_count`, `bad_prune_destination` | Pressure and rejects card |
| `cluster_info_stats4` | `num_duplicate_push_messages`, `skip_pull_response_shred_version`, `skip_pull_shred_version`, `skip_push_message_shred_version` | Duplicate pushes on the Entries card. The three shred version counts as one figure on the Pressure and rejects card. |
| `cluster_info_stats5` | `packets_received_push_messages_count`, `packets_received_pull_requests_count`, `packets_received_pull_responses_count`, `packets_received_ping_messages_count`, `packets_received_pong_messages_count`, `packets_received_prune_messages_count`, `packets_sent_push_messages_count`, `packets_sent_pull_requests_count`, `packets_sent_pull_responses_count`, `packets_sent_ping_messages_count`, `packets_sent_pong_messages_count`, `packets_sent_prune_messages_count`, `trim_crds_table_purged_values_count`, `num_unverifed_gossip_addrs` | Messages card, in packets. Entries trimmed. Contact records dropped because their address is not verified. |
| `cluster_info_crds_stats` | `all-push`, `all-pull`, and `<type>-push`, `<type>-pull` for each of the fourteen entry types | Entries accepted, by push, pull and type |
| `cluster_info_crds_stats_fails` | `all-push`, `all-pull`, and `<type>-push`, `<type>-pull` | Entries rejected, by push, pull and type |

### Per epoch

| Point | Fields read | Feeds |
| --- | --- | --- |
| `consensus_vote_metrics` | tag `address` (a vote account); `epoch`, `notar_vote_count`, `notar_vote_us_mean`, `notar_vote_us_stddev`, `notar_vote_us_maximum`, `finalize_vote_us_mean` | Under alpenglow, the Gossip peers table's vote arrival: how long after a slot began here each validator's votes arrived, over the last finished epoch, and how many notarize votes that covers. The Gossip page's certificate formation: the stake whose average notarize and finalize votes had arrived by each millisecond. Votor reports each epoch once, after a later one's slot is finalized; only the newest epoch is kept. Our own votes do not pass through it. Neither the column nor the formation is shown on 4.3, whose votor times a window's later slots from our replay and drops votes that arrive before it. |

### Read once, or on change

| Point | Fields read | Feeds |
| --- | --- | --- |
| `xdp-network-config` | tags `driver`, `zero_copy`; `vendor`, `model`, `kernel_version` | Host network card: the XDP transmit setup |
| `wfsm_gossip` | `online_stake`, `total_activated_stake` | The exact stake during the supermajority wait. The validator's own progress value is a whole percent. |

## Frozen banks

Replay sends a notification for each bank it freezes. The dashboard adds a sender to `ValidatorConfig::extra_bank_notification_senders`. A relay in the validator copies each notification to that sender and to RPC. The relay uses `try_send` on a channel of 512, so a stalled dashboard loses notifications and does not slow replay. Jito has its own fan out for this. The collector reads each bank once, at freeze, before the validator prunes it.

| Read off the bank | Feeds |
| --- | --- |
| `slot`, `parent_slot` | The key for each slot. Counts are the difference from the parent's totals. |
| `transaction_count`, `non_vote_transaction_count_since_restart` | Transactions and votes per block. The Cluster page's Transactions, per run of 20 slots. |
| `transaction_error_count`, `transaction_entries_count` | Failed transactions and entries per block. Failed transactions for TPS, summed along the working fork, the Cluster page's failed transactions, and the failed figure and filter on the schedule. |
| `read_cost_tracker`: block cost, block limit, account limit | Compute per block, against its limits. The Cluster page's CU Used. |
| `get_collector_fee_details`: total and priority fees | Base and priority fees per block. With the tips, what the block earned us. |
| `get_balance` of the eight tip accounts | Tips per block, as the difference from the parent (jito only) |
| `last_blockhash` | The blockhash of our blocks on Slot details |
| `get_program_accounts_modified_since_parent` for the config program | Validator names and icons that the block changed |
| `vote_accounts`, each ranked account's `last_voted_slot` (alpenglow only) | If the block's finalization certificate carried each validator's vote: a last vote within three slots of the newest. The Gossip page's finalization share and the peers table's Finalization column. |
| `status_cache`, read with `get_status` by each transaction's message hash and recent blockhash against the bank's `ancestors`; `get_signature_status_slot` for those not found, which are durable nonce transactions | Whether each non-vote transaction failed, for Slot details' fee payers fold and each of our blocks' top fee tables: every transaction in our blocks, and in other leaders' blocks only those of payers seen in ours this epoch. The bank is held until the blockstore has the whole block, and a block counts once its slot is rooted. |
| `epoch`, `feature_set` | The epoch a block's fee payers count in. The compute budget rules that turn a transaction's instructions into its priority fee; a v1 message states the fee itself. |

The dashboard keeps our blocks for the current epoch and the whole previous epoch. With `--history-dir`, it reads them back from its own recording at startup, with their turns, waterfalls, costs and fee tables, so a restart keeps them; a block the ledger still holds is kept only if `Blockstore::is_root` says it rooted. An event with these fields, sent when a block completes, removes the need to hold a bank.

## Gossip and bank forks before the wait

The supermajority wait runs inside the validator constructor, before the run command has handles. So the constructor sends gossip and bank forks on `ValidatorConfig::gossip_ready_sender` just before the wait. Every 250 ms, the dashboard compares the snapshot bank's staked validators with gossip, with the validator's own rule. It shows each validator's stake, version and gossip contact, and this validator's name.

The validator's own walk logs each node but emits only totals. An event for each node removes the dashboard's walk.

## Bank and bank forks reads

The collector polls every 200 ms and holds the bank forks read lock only to clone handles. The meters read the working bank once a second without the lock.

| Call | Feeds |
| --- | --- |
| `BankForks::root_bank`, `working_bank`, `highest_slot`, `frozen_banks` | The slot readouts. Per slot detail where no notification channel is wired. Once, at attach, validator names from the banks frozen while the ledger loaded, which replay does not notify. |
| `BankForks::migration_status`, `Bank::is_alpenglow` | The consensus in use, and which cluster tip to read |
| `Bank::vote_accounts`, with each account's `vote_state_view` | Our stake, commission, BLS key and vote credits this epoch under TowerBFT, against the best and the median. The Cluster card's counts and delinquency. Each validator's delinquency and last vote in the certificate lists, the Gossip page's peers table and the schedule's leader tags and conditions. Stake in the peer table and in the wait's list. |
| `Bank::get_rank_map` for this epoch and the next, `get_vat_health_for_next_epoch` | Under alpenglow: if our vote account has a seat this epoch and next, and how far it is short of the ticket. The header's "no seat" figure. |
| `Bank::get_lamports_per_signature`, `minimum_vote_account_balance_for_vat`, `get_minimum_balance_for_rent_exemption`, our vote account's `pending_delegator_rewards` | What voting costs: a day of fees under TowerBFT, the admission ticket under alpenglow, with the delegators' pending rewards the vote account must also hold. The header's balance warnings and the vote balance's runway. The base fee in our blocks' top fee tables. |
| `Bank::epoch_schedule`, `epoch`, `slot`, `block_height`, `ns_per_slot_at_slot` | This epoch card, block height and the configured slot time. The root bank's epoch also sets how far back our blocks are kept. |
| `Bank::get_slot_history` on the root bank | The epoch's skip rate, each leader's skip rate for the spread on the Cluster page's Skip Rate, and the produced and skipped counts on Slot details for this epoch and the last. The Cluster page's skips across the epoch, its most skipped leaders, and the previous epoch's share. Which slots were skipped, among them blocks replayed here that the chain then dropped. Unlike the ledger, it survives a restart. |
| `Bank::cluster_type` on the root bank | The cluster name in the header |
| `Bank::clock` | The measured slot rate, for the epoch countdown |
| `Bank::get_rank_map` | Our rank in the BLS rank map, to find our bit in a certificate |
| `Bank::get_account` for alpenglow's vote reward account, `epoch_stakes` and `epoch_stakes_from_slot` with their rank maps and `total_stake`, our vote account's epoch credits and `inflation_rewards_commission` | Under alpenglow, the This epoch card's reward: the producer bonus our blocks earned, voting as the epoch credits less that bonus, what each lost against the most the epoch pays, and the share our commission keeps. |
| `Bank::get_rank_map` for the epoch votor last reported | Each ranked validator's stake that epoch, and the total the certificates count against: the weights in the certificate formation |
| `Bank::snapshot_config_pubkeys`, then `Bank::get_account` for each and for each config account seen changing since; `Bank::get_program_accounts` for the config program only on a start from genesis | Validator names and icons from the config program: the whole set when the stream turns on |
| `BankForks::sharable_banks`, then `Bank::transaction_count`, `non_vote_transaction_count_since_restart` on its working bank | TPS, as the difference each second |
| `Bank::is_frozen`, `parent_slot` on the working bank | The working fork's newest frozen bank, whose failed count TPS reads |

## Gossip, blockstore, caches

| Call | Feeds |
| --- | --- |
| `ClusterInfo::all_peers`, `my_shred_version`, `my_contact_info`, `id` | Cluster versions. Each peer's client, version and address. Our identity, shred version and ports, which match the socket ingest rows to `/proc/net/udp`. Our gossip address and its country in the header. When we last heard each validator: "no gossip" after five minutes. |
| `ClusterInfo::all_peers`, with each contact's `rpc`, `outset` and local timestamp, and `gossip.crds` read with `get` for each peer's `SnapshotHashes` | The Gossip page's peers table: RPC port, last heard, start time, and snapshot lag behind our root. Read every five seconds, only while a page asks. |
| `ClusterInfo::all_peers`, with each contact's `rpc`, and `socket_addr_space` | The RPC node count: peers other than us with an RPC address in our address space |
| `ClusterInfo::all_peers` and `my_contact_info`, each contact's `gossip` address, with `Bank::vote_accounts` (alpenglow only) | The country of each staked vote account's node and of ours, looked up in the city and country tables every five seconds: the finalization share's median among validators in our country |
| `ClusterInfo::all_peers` and `my_contact_info`, each contact's `version`, `version().client()` and `gossip` address, with `Bank::vote_accounts` | The Cluster page's stake by client, with each client's main releases, and by country and continent. Read every fifteen seconds, only while the page asks. |
| `Bank::epoch_stakes` for the working bank's epoch: in process its `vote_accounts` with each account's stake and raw data, from events its rank map's identities and stakes; each gossip contact's `gossip` address, ours included | Leader Path: a location registered in a vote account (vote state version tag 4, the layout after V4, three i32 ECEF metres at byte 132, all zero meaning none; no such account exists before the vote program accepts it), else the leader's gossip address looked up in the city and country tables, and each leader's stake. Read every thirty seconds, only while the page asks. |
| `ClusterInfo::lookup_contact_info` for a contact's `gossip` address | The country of each leader on Leader Handoff's late list, of the leader now and of our node, looked up in the city and country tables every few seconds |
| `ClusterInfo::tvu_peers`, with each contact's wallclock | Who counts as seen during the supermajority wait |
| `Blockstore::meta`, `is_full`, `lowest_slot`, `ledger_path` | First shred times, and from them each epoch's mean slot time once caught up, the slot length in the certificate formation, and each delay on Leader Handoff, from the first shred of a leader's first slot and of the two slots before it. Skipped slots, how far back our blocks can be read, which blocks read back after a restart the ledger can still judge, and the ledger's filesystem |
| `Blockstore::is_root`, and `get_slot_components_with_shred_info` on a rooted block's last two FEC sets | Under alpenglow, the reward certificates in each rooted block's footer, read with the rank map. Our own blocks' footers this epoch, read again after a restart, for the producer bonus. A skipped block paid nobody, and one of ours leaves the produced list. Which blocks replayed here rooted; the root bank's slot history judges the rest. If our vote was paid for each slot, and how many slots each rank was paid this epoch. The cause of each unpaid slot, and the writer of each certificate. The count starts when the dashboard starts. The footer's `block_producer_time_nanos`, the leader's clock when it closed the block, is read for every rooted block, seat or not: the slot strip's time from the leader, and where Block life starts each block. For every rooted block too, the stake in its notarize reward certificate, which pays the slot eight back, and whether the finalization certificate it carries is the fast one: the Cluster page's Notarized Stake and Fast Finalization. |
| `Blockstore::get_slot_entries` on our slots, once full | Our blocks' non-vote transactions by message version: legacy, v0, v1 |
| `Blockstore::get_slot_entries` on every frozen bank's slot, once full, and `is_root` | Each non-vote transaction's fee payer, the first account key, for the fee payers fold. Its counts are kept for this epoch and the last and start when the dashboard starts. For our own blocks also each transaction's first signature, and its count of signatures, with those the precompiles verify read from their instruction data: the five payers and five transactions that paid the most, kept as long as the block. |
| `Blockstore::get_latest_optimistic_slots`, `highest_slot` | The cluster tip under TowerBFT: the last confirmed slot, but not below the highest slot with shreds. After a restart, the confirmed slot is older than the snapshot. The highest slot with shreds is the floor under alpenglow too. |
| `Blockstore::meta`, each slot's `parent_slot` walked down from the cluster tip | How far behind the cluster this node is, in blocks rather than slots, so slots the cluster skipped are not counted. Thirty-two parents at most each tick; past them, or below a slot whose parent is unknown, the rest is counted in slots. |
| `BlockCommitmentCache::highest_confirmed_slot`, `highest_super_majority_root`, `root` | The slot strip's confirmed, root and finalized positions, and the confirmed and finalized levels of its slots |
| `Validator::highest_finalized` | The cluster tip under alpenglow, from votor's last certificate, but not below the highest slot with shreds: votor's own certificate trails with replay after a restart |
| `LeaderScheduleCache::slot_leader_at`, `get_epoch_leader_schedule` with `get_leader_upcoming_slots`, `next_leader_slot` | The epoch's leader turns, our leader slots, the validators the peer table lists, and the countdown to our next slot. Each slot's leader and the two before, for Leader Handoff |
| `ValidatorStartProgress` | The boot phases and their times |
| The snapshot archive directories, through `agave_snapshots::paths`, and the intervals in `SnapshotConfig` | The newest full and incremental snapshots, their age, and when the next are due. A snapshot being written, and how long the last took. Under alpenglow, the slots each write spanned, which the miss list gives as a cause. Read every second, watched or not. |
| `solana_version::Version::this_build` | The client, version and commit in the header |

The certificate walk is the only place where the dashboard parses ledger bytes. A per slot event that names the validators each reward certificate paid would replace it. The leader knows this when it writes the footer.

## What the pages ask for

A page can ask for data that is too large or too rare to push. Each answer comes from what the dashboard keeps. No request reads a new input.

| Request | Answers with |
| --- | --- |
| `slot.range` | Up to 4,096 rows of the slot history, which holds 864,000 slots, two days at 200 ms each. With `--history-dir` the history is read back from the recording at startup, every slot as its last recorded update left it, except the notarized stake and the finalization path, which come from block footers and are not recorded. A slot this run builds or replays again takes this run's row; one the recording left below rooted is settled by the root bank's slot history once the root passes it. |
| `host.range` | One to three of the readings taken once a second, over a window: CPU use, load, memory in use, the validator's resident memory, bytes in and out, the fullest filesystem, the busiest disk, UDP drops on the validator's ports, transactions and failed transactions a second as `summary.tps_sample` sends them, and the slot time, the time from a leader closing its block to finalizing it here and the blocks behind the cluster as the summary last sent them. Each comes as a mean and a highest reading per step, in up to 240 steps of a second or more; a window over two days keeps its newest end. They are kept in memory for two days by the second, added as the meters read them and, with `--history-dir`, read back from the recording at startup. |
| `slot.chart` | One to five of the slot history's figures over a window: replay time, time to full, compute, transactions without votes, those that failed, repaired shreds, skipped slots, slot time, fees and, where the node knows the tip accounts, tips before any cut, the last two in lamports. Slot time runs from the last block to fill here to this one, in nanoseconds, divided by the slots it covers after skips. A slot has none where it filled before an earlier one or more than 64 slots after the last. Each comes as a mean, a highest block and that block's slot per step, in up to 240 steps, with the window's own mean and highest and up to ten blocks ranked by the first figure asked for. Skipped slots are instead the share of each step's slots skipped by leaders that were active, each placed by the block after it. A step with under half the slots of the fullest is left empty, and counts only in the window's mean. The reply names the lowest and highest slot of the window. A window of no more slots than the request's `each`, 240 at most, also comes slot by slot, 240 in all with those either side: when each began to arrive, whether it made a block, was skipped, is still arriving or was replayed while catching up, and its figures. A leader is down once it has skipped more than five turns in a row over 50,000 slots, from the sixth on, or from the first where no block is held from before them, or where the history holds no block of its. They come with the validator's own turns, how many were skipped, up to ten of the latest of those with which slots were skipped and the longest time in each without a block arriving, the five active leaders with most slots skipped, and the turns and slots of those down. Leaders come from the schedules of this epoch and the two before it, those of past epochs read back from the recording where there is one, and whether one is down from every slot the history holds, whatever the window. Replay time, time to full, slot time and skipped slots leave out the slots from before catching up after a start. |
| `slot.search` | Up to 128 leader turns that match a name, key or slot number, our own turns, a slot condition (skipped, slow for its place in the turn, our vote left out, few transactions, no tips), conditions on any column or on the leader (any of several names or keys, client, country, stake, voting now), and a range, from a slot or a time, down or up. One search at a time, on a blocking thread. |
| `slot.summary` | The same matches summed up over everything held (this epoch when nothing is asked): turns, slots, skipped, transactions, means of duration, replay (without the slots from before catching up after a start), fees, tips and compute, the same per leader client and country with the number of leaders behind each and duration split into each turn's first slot and the rest, the oldest slot held, and the clients and countries among staked nodes and scheduled leaders, and the staked nodes not voting now. Shares the search's one-at-a-time blocking thread. |
| `epoch.query` | The slots of this epoch or one of the two before it, leader turns, our leader slots and cost limits |
| `summary.displays` | Validator names and icons |
| `summary.misses`, `summary.written` | Our unrewarded votes, and how often our certificates left out each validator |
| `peers.gossip` | The Gossip page's peers table, with each staked node's delinquency and last vote |
| `peers.leaders` | Each staked node's and scheduled leader's client, version, address, country and stake, for schedule rows the peer table no longer holds |
| `produced.figures` | This epoch's blocks and all of the previous epoch's, newest first, 1,024 to a page: nine numbers per block, with their leader turns |
| `produced.detail` | Our blocks in a range of up to 64 slots, with their turns, waterfalls and costs; for a single slot, who paid the most in it |
| `rewind.range` | With `--history-dir`, the recorded segments' start, end and block count |
| `rewind.read` | One recorded block of up to 768 KB: the messages the feed published, with when each went out. Two decoded at a time, on blocking threads. |
| `rewind.jump` | What shows one recorded moment, in two parts: the last four blocks of messages before it whole, and those before them in the same segment without the ones a later message replaces or the page has no room for. Behind the same two permits as `rewind.read`. |
| `ask.status` | Whether the dashboard was given a key for a hosted model, the model's name, and whether viewers may give their own key |
| `ask.tool` | Served only with `--ask-key-file` or `--ask-viewer-keys`: one of seven reads a hosted model may ask for while answering a question, from the records above: up to 16 slots of the slot history with the leader and the medians of the 1,000 slots before; the count, mean, middle, 95th percentile, highest and worst slots of up to three slot series over up to six hours and the span before; our blocks in up to eight slots, with their turns, scheduler waterfalls and costs and the medians of our last 200 blocks; our leader slots in this or the last epoch, with the newest produced and skipped; up to three host readings; staked nodes in gossip ranked by stake, vote arrival, finalization share or handoff, with stake by client, version and country; and our newest unrewarded votes with the writers behind most. Numbers, flags, identity keys, country codes, client and version labels only: names, addresses, hashes and any other text are dropped. Two at a time, on blocking threads. |
| `cluster.charts` | The Cluster page: Transactions, CU Used, Slot Time, Notarized Stake and Fast Finalization in up to 120 bins from catching up to now, each at least three 20-slot runs wide, the epoch's skips, and stake by client and by country. Gathered on a page's first ask and every fifteen seconds while it keeps asking; charts held from an earlier viewing are not served. |
| `cluster.path` | Leader Path: per leader of the current epoch's schedule, in `epoch.new`'s order, how it is placed (a location registered in its vote account, else its gossip address's city, else its country), its continent, country, city and the point it is drawn at (inside its country where it has no city, which no hop is measured from), and its stake; and over every handoff in the schedule, the mean hop in km, the share staying in one continent and the share staying in one city, whole and in 120 spans. Repeat turns by one leader are no handoff. Gathered on a page's first ask, every thirty seconds while it keeps asking and at once on a new epoch; a reply held from an earlier viewing is not served. |

With `--ask-key-file`, the Ask page also posts each question, and up to three earlier ones with how they were read, to `/ask`. The dashboard sends them to Anthropic's API with a fixed prompt and tools and the newest slot. When the model asks for records, the dashboard runs the reads `ask.tool` serves, sends their results to Anthropic and hands them to the page, in up to four rounds, then answers with the model's final call. This is the one route that sends a viewer's words, and those reads' numbers, out of the box. With `--ask-viewer-keys`, a viewer may instead give their own Anthropic key, and their browser sends the question, and the reads it fetches through `ask.tool`, to Anthropic directly; the question itself never reaches the dashboard, only the model's read requests do. The page then reads the same requests as above to work out what the call asks for; nothing the model read is shown as a figure.

## The host

The validator does not own these inputs. The dashboard reads them directly:

- CPU, load and memory: `/proc/stat`, `/proc/loadavg`, `/proc/meminfo`, and `/proc/self/status` for the validator's resident memory (`VmRSS`) and its split into heap, mapped files and shared memory (`RssAnon`, `RssFile`, `RssShmem`).
- Disks: `/proc/diskstats`, `statvfs` on the ledger, accounts and snapshot paths, and `/sys/dev/block/<major>:<minor>` with its `partition` marker. How full also reads the size of each snapshot archive, the names beside each accounts directory for leftover `*_to_be_deleted` directories, and `st_dev` to match each part to its filesystem.
- Network: `/proc/net/dev`, `/proc/net/route` for each interface's routes and the IPv4 default route, and `/sys/class/net/<interface>` (`type`, `flags`, `operstate`, `mtu`, `uevent`, the `device`, `bonding`, `bridge` and `tun_flags` entries, and the `master` link). The host total counts the interfaces with a `device` link, leaving out any whose `master` also has one, and counts every interface but loopback where none has one. A container holding both a passed-through NIC and a veth counts only the NIC. Each second, one read of `/proc/net/dev`, with each interface's `device` and `master` links, gives the host total and every interface's traffic over the same interval; `/proc/net/route` and the other `/sys/class/net` entries are read every five seconds.
- Sockets: `/proc/net/udp` and `udp6`, for drops and queues.
- Threads: `comm`, `schedstat` and `status` under `/proc/self/task`.
- CPU governor: `/sys/devices/system/cpu/cpu0/cpufreq/scaling_governor`.

The kernel counts socket drops but not deliveries. The delivered counts come from the datapoints above.

The threads are read only while a page is open. The rest is read whether or not one is, once a second and the interfaces' kinds and routes every five, so the two days of readings `host.range` answers from are whole while the dashboard runs, but for transactions a second, the slot time, the finality and the blocks behind the cluster, which skip the seconds spent catching up. They begin when it attaches to the validator, and a restart leaves a gap.

## Built in

- `geoip/country-ipv4.bin.gz`: DB-IP's IP to Country Lite, IPv4 rows, December 2026, packed by `geoip/generate.py`. Each peer's gossip address without a city in the table below is looked up in it for the country code on the Schedule and Gossip pages and on Leader Handoff, and for the finalization share in our country. Unpacked once, on first use.
- `geoip/city-ipv4.bin.gz`: DB-IP's IP to City Lite, December 2026, IPv4 rows inside the networks of `geoip/staked-asns.txt` (chosen with DB-IP's IP to ASN Lite), packed by `geoip/generate.py`. Each scheduled leader's gossip address is looked up in it for Leader Path's map, city and hop distances, and every country lookup takes the city's country first. Unpacked once, on first use.
- `geoip/country-points.txt`: a point inside each country, the label points of Natural Earth 5.1.2's 1:10m countries and map subunits, written by `geoip/points.py`. Leader Path draws a leader with a country and no city there.

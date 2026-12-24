package com.lightning.mod.core.session;

import java.io.File;
import java.util.ArrayDeque;
import java.util.Deque;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.concurrent.atomic.AtomicLong;

/**
 * 追踪命令/工具发起的「服务端扫描 → 客户端烘焙落盘」两段导出生命周期。
 *
 * <p>
 * 用于保证集成服同名导出具备两条不变式：
 * <ol>
 * <li>服务端只将扫描中间态通过内存发送，不提前覆写 {@code structure_exports/<name>.json}，
 * 客户端烘焙或编码失败时旧成品原样保留；</li>
 * <li>{@link com.lightning.mod.client.controlplane.mc.cmd.CommandArtifactRegistrar.SceneFile}
 * 借助本追踪器区分「本次导出已原子落盘」与「磁盘上残留的是旧成品」，避免把保留下来的旧文件误登记为新产物。</li>
 * </ol>
 */
public final class SceneExportTracker {

    public enum State {
        PENDING,
        SUCCEEDED,
        FAILED
    }

    public static final class Record {

        private final long id;
        private final String fileName;
        private volatile State state = State.PENDING;
        private volatile File writtenFile;
        private volatile String error;

        Record(long id, String fileName) {
            this.id = id;
            this.fileName = fileName;
        }

        public long id() {
            return id;
        }

        public String fileName() {
            return fileName;
        }

        public State state() {
            return state;
        }

        public File writtenFile() {
            return writtenFile;
        }

        public String error() {
            return error;
        }

        void succeed(File file) {
            this.writtenFile = file;
            this.error = null;
            this.state = State.SUCCEEDED;
        }

        void fail(String message) {
            this.error = message == null || message.isEmpty() ? "导出失败" : message;
            this.state = State.FAILED;
        }
    }

    private static final int MAX_PENDING_PER_FILE = 64;
    private static final int MAX_TRACKED_FILES = 256;

    private static final Object LOCK = new Object();
    private static final AtomicLong SEQ = new AtomicLong(1L);
    private static final Map<String, Deque<Record>> PENDING_QUEUES = new HashMap<String, Deque<Record>>();
    private static final Map<String, Record> LATEST_BY_FILE = new LinkedHashMap<String, Record>(32, 0.75f, true) {

        private static final long serialVersionUID = 1L;

        @Override
        protected boolean removeEldestEntry(Map.Entry<String, Record> eldest) {
            if (size() > MAX_TRACKED_FILES) {
                PENDING_QUEUES.remove(eldest.getKey());
                return true;
            }
            return false;
        }
    };

    private SceneExportTracker() {}

    /** 服务端提交一次客户端烘焙导出前调用，登记新的 PENDING 记录（同文件名按 FIFO 队列匹配）。 */
    public static Record begin(String fileName) {
        if (fileName == null || fileName.isEmpty()) {
            return null;
        }
        Record rec = new Record(SEQ.getAndIncrement(), fileName);
        synchronized (LOCK) {
            Deque<Record> q = PENDING_QUEUES.get(fileName);
            if (q == null) {
                q = new ArrayDeque<Record>(2);
                PENDING_QUEUES.put(fileName, q);
            }
            while (q.size() >= MAX_PENDING_PER_FILE) {
                q.pollFirst();
            }
            q.addLast(rec);
            LATEST_BY_FILE.put(fileName, rec);
        }
        return rec;
    }

    /** 发包异常回滚：从待完成队列移除指定记录并标为 FAILED，避免阻塞后续同文件名导出。 */
    public static void markSendFailed(Record rec, String error) {
        if (rec == null) {
            return;
        }
        synchronized (LOCK) {
            Deque<Record> q = PENDING_QUEUES.get(rec.fileName);
            if (q != null) {
                q.remove(rec);
                if (q.isEmpty()) {
                    PENDING_QUEUES.remove(rec.fileName);
                }
            }
        }
        rec.fail(error);
    }

    /** 查询指定文件名的最新导出记录（可能为 null）。 */
    public static Record latest(String fileName) {
        if (fileName == null || fileName.isEmpty()) {
            return null;
        }
        synchronized (LOCK) {
            return LATEST_BY_FILE.get(fileName);
        }
    }

    /** 客户端完成最终文件原子落盘后调用，按 FIFO 结算最早的一条 PENDING 记录。 */
    public static void markSucceeded(String fileName, File writtenFile) {
        Record rec = pollPending(fileName);
        if (rec != null) {
            rec.succeed(writtenFile);
        }
    }

    /** 客户端烘焙或 Envelope 编码失败（未覆盖最终文件）后调用，按 FIFO 结算最早的一条 PENDING 记录。 */
    public static void markFailed(String fileName, String error) {
        Record rec = pollPending(fileName);
        if (rec != null) {
            rec.fail(error);
        }
    }

    private static Record pollPending(String fileName) {
        if (fileName == null || fileName.isEmpty()) {
            return null;
        }
        synchronized (LOCK) {
            Deque<Record> q = PENDING_QUEUES.get(fileName);
            if (q == null || q.isEmpty()) {
                return null;
            }
            Record head = q.pollFirst();
            if (q.isEmpty()) {
                PENDING_QUEUES.remove(fileName);
            }
            return head;
        }
    }

    /** 单测专用：清空全部追踪状态。 */
    public static void clearForTest() {
        synchronized (LOCK) {
            PENDING_QUEUES.clear();
            LATEST_BY_FILE.clear();
        }
    }
}

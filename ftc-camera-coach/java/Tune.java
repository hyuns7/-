package org.firstinspires.ftc.teamcode;

import org.firstinspires.ftc.robotcore.internal.system.AppUtil;

import java.io.File;
import java.io.FileInputStream;
import java.io.InputStreamReader;
import java.io.Reader;
import java.nio.charset.StandardCharsets;
import java.util.Properties;

/**
 * Tune - 빌드 없이 숫자를 바꾸는 튜닝 도우미 (FTC 카메라 코치용)
 *
 * 값 파일: OnBot Java 의 /src/tuning/values.properties
 *          (Control Hub 안에서는 /sdcard/FIRST/java/src/tuning/values.properties)
 *
 * 쓰는 법 (반복형 OpMode):
 *   public void init() {
 *       Tune.load();
 *   }
 *   public void loop() {
 *       Tune.update();   // 파일이 바뀌면 실행 중에도 새 값을 읽는다 (원하지 않으면 이 줄을 빼면 됨)
 *       double v = Tune.get("SHOOT_VELOCITY", 2500);   // 파일에 없으면 2500
 *       telemetry.addData("Tune", Tune.status());
 *   }
 *
 * 값을 다 찾으면 그 숫자를 코드 상수에 직접 넣고(대회용), Tune 호출은 빼도 된다.
 */
public final class Tune {
    private Tune() {}

    public static final File FILE =
            new File(AppUtil.FIRST_FOLDER, "java/src/tuning/values.properties");

    private static final Properties props = new Properties();
    private static long lastModified = -1;
    private static long lastLength = -1;
    private static long lastCheckMs = 0;
    private static int loads = 0;
    private static String error = null;

    /** 파일을 (다시) 읽는다. INIT 에서 한 번 부르면 된다. */
    public static synchronized void load() {
        lastCheckMs = System.currentTimeMillis();
        if (!FILE.exists()) {
            props.clear();
            lastModified = -1;
            lastLength = -1;
            error = "값 파일 없음 (코드의 기본값 사용)";
            return;
        }
        Properties fresh = new Properties();
        try (Reader r = new InputStreamReader(new FileInputStream(FILE), StandardCharsets.UTF_8)) {
            fresh.load(r);
            props.clear();
            props.putAll(fresh);
            lastModified = FILE.lastModified();
            lastLength = FILE.length();
            loads++;
            error = null;
        } catch (Exception e) {
            error = "읽기 실패: " + e.getMessage();   // 실패하면 이전 값을 그대로 쓴다
        }
    }

    /** 파일이 바뀌었으면 다시 읽고 true. loop() 에서 불러도 0.3초에 한 번만 확인한다. */
    public static synchronized boolean update() {
        long now = System.currentTimeMillis();
        if (now - lastCheckMs < 300) return false;
        lastCheckMs = now;
        long m = FILE.exists() ? FILE.lastModified() : -1;
        long len = FILE.exists() ? FILE.length() : -1;
        if (m != lastModified || len != lastLength) {
            load();
            return error == null;
        }
        return false;
    }

    public static synchronized double get(String key, double def) {
        String s = props.getProperty(key);
        if (s == null) return def;
        try { return Double.parseDouble(s.trim()); } catch (NumberFormatException e) { return def; }
    }

    public static int getInt(String key, int def) {
        return (int) Math.round(get(key, def));
    }

    public static synchronized boolean getBool(String key, boolean def) {
        String s = props.getProperty(key);
        if (s == null) return def;
        s = s.trim().toLowerCase();
        if (s.equals("true") || s.equals("1") || s.equals("on")) return true;
        if (s.equals("false") || s.equals("0") || s.equals("off")) return false;
        return def;
    }

    public static synchronized String getString(String key, String def) {
        String s = props.getProperty(key);
        return s == null ? def : s.trim();
    }

    /** 텔레메트리용 한 줄 상태 */
    public static synchronized String status() {
        if (error != null) return error;
        return "v" + props.getProperty("_version", "?") + " (" + props.size() + "개 값, " + loads + "번 읽음)";
    }
}

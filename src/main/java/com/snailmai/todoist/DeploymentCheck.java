package com.snailmai.todoist;

import java.net.URI;
import java.net.http.*;
import java.time.Duration;
import java.util.*;

/** 部署检查只访问回环健康接口和公开页面，不发送任务命令。 */
public final class DeploymentCheck {
    private DeploymentCheck() {}

    public static void runOrExit(String[] args) {
        try { run(args); }
        catch (Failure failure) { System.err.println("Check failed: " + failure.code); System.exit(1); }
        catch (Exception ignored) { System.err.println("Check failed: SERVICE_UNAVAILABLE"); System.exit(1); }
    }
    static void run(String[] args) throws Exception {
        Failure.require(args.length == 2 && Set.of("http://127.0.0.1:8081", "http://127.0.0.1:8789", "https://tools.20242233.xyz").contains(args[1]), "INVALID_REQUEST");
        String base = args[1];
        HttpClient client = HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(3)).followRedirects(HttpClient.Redirect.NEVER).build();
        List<String> paths = base.endsWith(":8081") ? List.of("/todoist/health", "/tools/get/randompwd?num=16&quantity=1")
            : List.of("/", "/Todoist", "/ToolsCryption", "/GetRandomPWD", "/api/tools/get/randompwd?num=16&quantity=1");
        for (String path : paths) {
            var request = HttpRequest.newBuilder(URI.create(base + path)).timeout(Duration.ofSeconds(8)).build();
            Failure.require(client.send(request, HttpResponse.BodyHandlers.discarding()).statusCode() == 200, "SERVICE_CHECK_FAILED");
        }
        System.out.println("HTTP checks passed; no task commands sent");
    }
}

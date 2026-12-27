package com.test.blog;

import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Duration;
import java.util.UUID;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.test.context.DynamicPropertyRegistry;
import org.springframework.test.context.DynamicPropertySource;
import tools.jackson.databind.json.JsonMapper;
import static org.junit.jupiter.api.Assertions.*;

/** 两组入口必须在同一个真实 HTTP 端口共存，写操作仅使用合成文件。 */
@SpringBootTest(webEnvironment = SpringBootTest.WebEnvironment.RANDOM_PORT)
class UnifiedBackendTests {
    @TempDir static Path root;
    @Value("${local.server.port}") int port;

    @DynamicPropertySource
    static void taskPaths(DynamicPropertyRegistry registry) {
        registry.add("todoist.task-file", () -> root.resolve("todo.md").toString());
        registry.add("todoist.archive-file", () -> root.resolve("archive.md").toString());
        registry.add("todoist.state-dir", () -> root.resolve("state").toString());
        registry.add("todoist.recurring.enabled", () -> "false");
    }

    private final HttpClient client = HttpClient.newHttpClient();
    private final JsonMapper json = JsonMapper.builder().build();

    private HttpResponse<String> request(String path, String body) throws Exception {
        var builder = HttpRequest.newBuilder(URI.create("http://127.0.0.1:" + port + path))
            .timeout(Duration.ofSeconds(5));
        if (body != null) builder.header("Content-Type", "application/json")
            .POST(HttpRequest.BodyPublishers.ofString(body));
        return client.send(builder.build(), HttpResponse.BodyHandlers.ofString());
    }

    @Test
    void bothModulesServeOnSamePort() throws Exception {
        Files.writeString(root.resolve("todo.md"), "# P0\n\n# P1\n\n# P2\n\n# P3\n\n");
        Files.writeString(root.resolve("archive.md"), "# AI Todoist Archive\n\n");
        var tools = request("/tools/get/randompwd?num=10&quantity=1", null);
        assertEquals(200, tools.statusCode());
        assertEquals(10, tools.body().strip().length());
        assertEquals("no-store", tools.headers().firstValue("Cache-Control").orElse(""));
        assertEquals(200, request("/todoist/health", null).statusCode());
        assertEquals(0, json.readTree(request("/todoist/tasks", null).body()).path("tasks").size());
        var id = UUID.randomUUID();
        String body = "{\"operation\":\"add\",\"requestId\":\"" + id +
            "\",\"fields\":{\"name\":\"合成统一服务任务\",\"priority\":\"P1\"}}";
        assertEquals(202, request("/todoist/commands", body).statusCode());
        String status = "";
        for (int attempt = 0; attempt < 50; attempt++) {
            status = json.readTree(request("/todoist/commands?requestId=" + id, null).body()).path("status").asText();
            if (!status.equals("queued") && !status.equals("running")) break;
            Thread.sleep(50);
        }
        assertEquals("completed", status);
        var tasks = json.readTree(request("/todoist/tasks", null).body()).path("tasks");
        assertEquals(1, tasks.size());
        assertEquals("P1", tasks.get(0).path("priority").asText());
        assertEquals(404, request("/todoist/unknown", null).statusCode());
        assertEquals(404, request("/unknown", null).statusCode());
    }
}

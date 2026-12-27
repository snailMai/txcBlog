package com.test.blog;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;

/** 工具和 Todoist 共用一个启动入口及回环 HTTP 服务。 */
@SpringBootApplication(scanBasePackages = {"com.test.blog", "com.snailmai.todoist"})
public class BlogApplication {
    public static void main(String[] args) {
        if (args.length > 0 && args[0].equals("--check-service")) {
            com.snailmai.todoist.DeploymentCheck.runOrExit(args);
            return;
        }
        SpringApplication.run(BlogApplication.class, args);
    }
}

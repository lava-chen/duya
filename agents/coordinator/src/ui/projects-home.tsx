import React from "react";
import { Button, Icon } from "@duya/ui/primitives";
import styles from "./projects-home.module.css";

export function ProjectsHome({ canCreate, onCreate, t }: {
  canCreate: boolean; onCreate(): void; t(en: string, zh: string): string;
}) {
  return <section className={styles.home} aria-labelledby="coordinator-projects-home-title">
    <h1 id="coordinator-projects-home-title">{t("Projects", "项目")}</h1>
    <div className={styles.layout}>
      <div className={styles.intro}>
        <span className={styles.mark}><Icon name="chat" /></span>
        <h2>{t("One conversation for the whole project", "一个主对话，推进整个项目")}</h2>
        <p>{t("Discuss the goal here. Delegate a thread when work can happen separately, then come back to review what it found.",
          "在主对话里说清目标。能单独推进的事交给线程去做，再回到这里看进展、验收结果。")}</p>
        <ul>
          <li><Icon name="branch" />{t("Open a worker thread without leaving the main conversation.", "点开子线程时，主对话仍留在旁边。")}</li>
          <li><Icon name="files" />{t("Keep instructions and references with the project.", "把项目指令和资料留在项目里。")}</li>
          <li><Icon name="folder" />{t("Choose which local folder the project can use.", "自己选择项目可以使用的本地文件夹。")}</li>
        </ul>
        {canCreate ? <Button className={styles.create} onClick={onCreate}><Icon name="plus" size="sm" />{t("New project", "新建项目")}</Button>
          : <p>{t("To create a project, open Coordinator on a computer that runs its local Kernel.",
            "要新建项目，请在运行本地 Kernel 的电脑上打开 Coordinator。")}</p>}
      </div>
      <figure className={styles.preview}>
        <figcaption>{t("Example conversation", "对话示例")}</figcaption>
        <p className={styles.user}>{t("Can you check why the export is slow?", "能查一下为什么导出变慢了吗？")}</p>
        <p>{t("I’ll check the logs and find where it spends the most time.", "我先看日志，找出时间主要花在哪一步。")}</p>
        <p className={styles.job}><Icon name="computer" size="sm" />{t("Investigate the export", "排查导出耗时")}</p>
        <p className={styles.user}>{t("Write up the cause first. Don’t change the code yet.", "先把原因写清楚，暂时不改代码。")}</p>
      </figure>
    </div>
  </section>;
}

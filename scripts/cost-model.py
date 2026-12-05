H = 730


def monthly(n, sql="g1-small", n8n=True, ai_in_per_m=1.65, ai_out_per_m=8.25):
    busy = 2000 + 450 * n
    api = busy * 0.0000336 + busy * 0.5 * 0.0000035
    job_s = 720 * 20 * n
    jobs = job_s * 0.0000216 + job_s * 0.5 * 0.0000024
    sql_inst = {"f1-micro": 0.0137, "g1-small": 0.0455, "n1-standard-1": 0.0878}[sql] * H
    sql_store = 3.0 if n <= 10 else 5.0
    secrets = max(0, 2 * n + 6 - 6) * 0.000082192 * H + max(0, 720 * n - 10000) / 10000 * 0.03
    ar = (2 - 0.5) * 0.000136986 * H
    nat = 0.0014 * 3 * H + 0.005 * H + 0.045 * (n + 1)
    vm = (0.0214914 * H + 1.0) if n8n else 0.0
    infra = api + jobs + sql_inst + sql_store + secrets + ar + nat + vm
    ai = 0.57 * n * ai_in_per_m + 0.204 * n * ai_out_per_m
    return round(infra, 2), round(ai, 2)


if __name__ == "__main__":
    for n, sql in ((1, "g1-small"), (10, "g1-small"), (50, "n1-standard-1")):
        print(n, monthly(n, sql))
